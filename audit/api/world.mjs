// An isolated test world: its own in-memory MongoDB (replica set), no real email, payments or providers.
import mongoose from 'mongoose'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { completeFields } from '../../test/complete-profile.js'
import { limitNames } from '../../src/config/limits.js'

Object.assign(process.env, { NODE_ENV: 'test', ADMIN_MFA: 'required', JWT_SECRET: 'audit-only-'.repeat(5), HEALTH_DATA_KEY: 'ab'.repeat(32), CLIENT_URL: 'http://localhost:5173', CARE_MOCK_PAYMENTS: 'true' })
for (const name of ['BREVO_API_KEY', 'SMTP_HOST', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'REDIS_URL', 'MONGODB_URI']) delete process.env[name]
// Limits are tested on their own (integration/limits); here every request must reach its handler.
for (const name of limitNames) process.env['RATE_LIMIT_' + name.toUpperCase().replaceAll('-', '_')] = '1000000/60'
export const quiet = () => { for (const k of ['log', 'info', 'warn', 'error', 'debug']) console[k] = () => {} }

export async function createWorld() {
  const db = await MongoMemoryReplSet.create({ binary: { version: '7.0.14' }, instanceOpts: [{ args: process.platform === 'win32' ? [] : ['--nounixsocket'] }], replSet: { count: 1, storageEngine: 'wiredTiger' } })
  await mongoose.connect(db.getUri('audit'))
  const { createApp } = await import('../../src/app.js')
  const { signAccessToken, encrypt, encryptBuffer } = await import('../../src/care/security.js')
  const M = await import('../../src/care/models.js')
  const { default: User } = await import('../../src/models/User.js')
  const { default: Booking } = await import('../../src/models/Booking.js')
  const { ContentItem } = await import('../../src/content/models.js')
  const app = createApp()
  await Promise.all(Object.values(mongoose.models).map(m => m.init()))
  const PASSWORD = 'Meadow-Lantern-42'
  const passwordHash = await User.hashPassword(PASSWORD)
  let n = 0
  const person = (role, name, extra = {}) => User.create({ name, email: `${name.toLowerCase().replace(/\W+/g, '.')}.${++n}@audit.test`, role, passwordHash, emailVerified: true, verificationMethod: 'admin', status: 'active', profile: { completed: true },
    ...(['admin', 'superadmin', 'staff'].includes(role) ? { mfaEnabled: true, adminUsername: name.toLowerCase().replace(/\W+/g, '') + n } : {}), ...extra })
  const day = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(Date.now() + d * 86400000))
  const ids = {}

  const users = {
    mother: await person('mother', 'Asha Owner'), otherMother: await person('mother', 'Bina Other'),
    expert: await person('expert', 'Meera Expert'), otherExpert: await person('expert', 'Ritu Other'),
    pendingExpert: await person('expert', 'Pia Pending', { status: 'pending' }),
    staff: await person('staff', 'Desk Staff', { adminPermissions: [] }),
    admin: await person('superadmin', 'Owner Admin'),
  }
  const { mother, expert, otherExpert, otherMother } = users
  await M.Mother.create({ user: mother.id, coach: expert.id, consents: { terms: true, privacy: true, shareMedical: true }, credits: 20, plan: 'village' })
  await M.Mother.create({ user: otherMother.id, coach: otherExpert.id, consents: { terms: true, privacy: true }, credits: 20, plan: 'village' })
  for (const e of [expert, otherExpert]) {
    await M.Expert.create({ ...completeFields(e.id, { serviceTypes: ['nutrition'] }), accepting: true, verification: { status: 'approved', documents: [] } })
    await M.Availability.create({ expert: e.id, weekly: Array.from({ length: 7 }, (_, dow) => ({ dow, start: '08:00', end: '20:00' })), minNoticeH: 0, maxPerDay: 20 })
  }
  const service = await M.Service.create({ expert: expert.id, type: 'nutrition', title: 'Nutrition session', durationMin: 45, priceInr: 1200 })
  const booking = async (offset, status, extra = {}) => Booking.create({ mother: mother.id, user: mother.id, expert: expert.id, service: service.id, mode: 'instant', name: mother.name, email: mother.email,
    startAt: new Date(Date.now() + offset * 86400000), endAt: new Date(Date.now() + offset * 86400000 + 2700000), durationMin: 45, preferredDate: new Date(Date.now() + offset * 86400000), dateKey: day(offset), timeSlot: '10:00', expertKey: expert.id, expertId: expert.id, expertName: expert.name, status, payment: { kind: 'credit', amount: 0 }, notes: 'OWNER-PRIVATE-NOTE', ...extra })
  const upcoming = await booking(3, 'confirmed'), done = await booking(-3, 'completed'), requested = await booking(5, 'requested', { mode: 'request' })
  const note = await M.Note.create({ booking: done.id, expert: expert.id, mother: mother.id, summary: 'OWNER-PRIVATE-SUMMARY', recommendations: [], status: 'published', publishedAt: new Date() })
  await M.LiveNote.create({ booking: upcoming.id, expert: expert.id, cipher: encrypt('OWNER-PRIVATE-LIVE') })
  const task = await M.Task.create({ mother: mother.id, expert: expert.id, title: 'OWNER-PRIVATE-TASK', category: 'Nutrition', frequency: 'daily' })
  const journal = await M.Journal.create({ mother: mother.id, date: day(0), mood: 3, shared: true, noteCipher: encrypt('OWNER-PRIVATE-JOURNAL') })
  const thread = await M.Thread.create({ mother: mother.id, expert: expert.id })
  const message = await M.Message.create({ thread: thread.id, sender: expert.id, bodyCipher: encrypt('OWNER-PRIVATE-MESSAGE') })
  const review = await M.Review.create({ booking: done.id, mother: mother.id, expert: expert.id, stars: 4, text: 'fine' })
  const group = await M.Group.create({ host: expert.id, title: 'Circle', startAt: new Date(Date.now() + 4 * 86400000), durationMin: 60, capacity: 8, priceInr: 0, status: 'live' })
  const registration = await M.GroupRegistration.create({ group: group.id, mother: mother.id, amount: 0, status: 'confirmed' })
  const bytes = Buffer.from('%PDF-1.4 OWNER-PRIVATE-DOCUMENT')
  const document = await M.Document.create({ owner: mother.id, name: 'OWNER-PRIVATE.pdf', mime: 'application/pdf', cipher: encryptBuffer(bytes), size: bytes.length })
  const refund = await M.RefundRequest.create({ booking: upcoming.id, mother: mother.id, reason: 'OWNER-PRIVATE-REASON' })
  const post = await M.CommunityPost.create({ author: mother.id, body: 'A question about sleep' })
  const notification = await M.Notification.create({ user: mother.id, type: 'x', title: 'OWNER-PRIVATE-NOTICE', body: 'b' })
  const payout = await M.Payout.create({ expert: expert.id, gross: 1, fee: 0, tds: 0, net: 1 })
  const item = await ContentItem.create({ type: 'blog', title: 'Sample', slug: 'sample', summary: 's', body: 'b', status: 'published', publishedAt: new Date() })
  const expertProfile = await M.Expert.findOne({ user: expert.id })
  Object.assign(ids, { service: service.id, booking: upcoming.id, done: done.id, requested: requested.id, note: note.id, task: task.id, journal: journal.id, thread: thread.id, message: message.id, review: review.id, group: group.id, registration: registration.id, document: document.id, refund: refund.id, post: post.id, notification: notification.id, payout: payout.id, item: item.id, expertProfile: expertProfile.id })

  const token = (user, options = {}) => signAccessToken(user, { sid: 'audit', mfa: true, ...options })
  const reset = () => Promise.all(['ratecounters', 'loginthrottles'].map(c => mongoose.connection.collection(c).deleteMany({})))
  return { app, mongoose, M, User, Booking, ContentItem, users, ids, token, reset, PASSWORD, day, stop: async () => { await mongoose.disconnect(); await db.stop() } }
}

/** The id that belongs to the owner for a given route, so another account can try to use it. */
export function fill(path, ids, users) {
  const pick = path.includes('/bookings/:id/live-notes') || path.includes('/refund-request') ? ids.booking
    : /\/bookings\/:id\/(note|review|receipt)$/.test(path) ? ids.done
    : /\/bookings\/:id\/(accept|propose|choose|decline)$/.test(path) ? ids.requested
    : path.includes('bookings') ? ids.booking
    : path.includes('refund-requests') ? ids.refund
    : path.includes('/documents/:id') ? ids.document
    : path.includes('group-registrations') ? ids.registration
    : path.includes('groups') ? ids.group
    : path.includes('/notes/') ? ids.note
    : path.includes('/tasks/:id') ? ids.task
    : path.includes('/journal/') ? ids.journal
    : path.includes('/threads/') ? ids.thread
    : path.includes('/messages/') || path.includes('reported-messages') ? ids.message
    : path.includes('/reviews/') ? ids.review
    : path.includes('/community/posts') ? ids.post
    : path.includes('/notifications/') ? ids.notification
    : path.includes('/payouts/') ? ids.payout
    : path.includes('/content') ? ids.item
    : path.includes('/services/') ? ids.service
    : /\/admin\/experts\/|\/admin\/care\/experts/.test(path) ? ids.expertProfile
    : path.includes('/clients/') ? users.mother.id
    : path.includes('/experts/') ? users.expert.id
    : path.includes('/staff/') ? users.staff.id
    : path.includes('/users/') ? users.mother.id
    : path.includes('/attention/') ? users.mother.id
    : ids.booking
  return path.replace(':resource', 'users').replace(':kind', 'blog').replace(':slug', 'sample')
    .replace(':documentId', ids.document).replace(':photoId', '4'.repeat(24)).replace(/:\w+/, pick)
}
