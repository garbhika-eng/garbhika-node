// One test per problem found in the dashboard audit (mother, expert and admin workspaces).
import { before, after, test } from 'node:test'
import assert from 'node:assert/strict'
import request from 'supertest'
import mongoose from 'mongoose'
import jwt from 'jsonwebtoken'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { completeFields } from '../test/complete-profile.js'
import { createApp } from '../src/app.js'
import User from '../src/models/User.js'
import Booking from '../src/models/Booking.js'
import AuditLog from '../src/models/AuditLog.js'
import * as M from '../src/care/models.js'
import { encrypt } from '../src/care/security.js'
import { createBooking } from '../src/care/booking.js'
import { ACCESS_CLAIMS } from '../src/services/tokens.js'
// These tests cover the Google features, which are off unless switched on.
process.env.GOOGLE_ENABLED = 'true'

let db, app, mother, expert, other, admin, owner, service, otherService, ip = 0
const originalFetch = global.fetch
const HOUR = 3600000, DAY = 24 * HOUR
const day = n => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(Date.now() + n * DAY))
const at = (n, time) => `${day(n)}T${time}:00+05:30`
const token = u => jwt.sign({ sub: u.id, purpose: 'access', version: u.tokenVersion || 0 }, process.env.JWT_SECRET, { expiresIn: '15m', ...ACCESS_CLAIMS })
const nextIp = () => `10.0.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`
const as = (u, method, path) => request(app)[method]('/api' + path).set('Authorization', 'Bearer ' + token(u)).set('X-Forwarded-For', nextIp())
const fresh = u => User.findById(u.id)
const notices = (user, type) => M.Notification.find({ user: user.id, type })
const ok = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body }
const book = (startAt, extra = {}) => createBooking(mother, { serviceId: service.id, mode: 'instant', startAt, paymentKind: 'paid', acceptedTerms: true, reason: 'Nutrition advice', ...extra })
const toPast = b => Booking.updateOne({ _id: b.id }, { $set: { startAt: new Date(Date.now() - 3 * HOUR), endAt: new Date(Date.now() - 2 * HOUR) } })

async function person(role, name, email, extra = {}) {
  return User.create({ name, email, role, passwordHash: 'unused', emailVerified: true, status: 'active', profile: { completed: true }, ...extra })
}
async function professional(user, extra = {}) {
  await M.Expert.create({
    ...completeFields(user.id, { serviceTypes: ['nutrition'] }), accepting: true, verification: { status: 'approved', documents: [] },
    googleCipher: encrypt({ calendarId: 'test', accessToken: 'test', expiresAt: Date.now() + 30 * DAY }), ...extra,
  })
  await M.Availability.create({ expert: user.id, weekly: Array.from({ length: 7 }, (_, dow) => ({ dow, start: '08:00', end: '20:00' })), minNoticeH: 0, maxPerDay: 20 })
  return M.Service.create({ expert: user.id, type: 'nutrition', title: 'Nutrition session', durationMin: 45, priceInr: 1200 })
}

before(async () => {
  delete process.env.RAZORPAY_KEY_ID
  process.env.NODE_ENV = 'development'
  process.env.CARE_MOCK_PAYMENTS = 'true'
  process.env.JWT_SECRET = 'dashboard-fixes-secret-with-32-characters'
  process.env.CLIENT_URL = 'http://localhost:5173'
  db = await MongoMemoryReplSet.create({ binary: { version: '7.0.14' }, instanceOpts: [{ args: (process.platform === 'win32' ? [] : ['--nounixsocket']) }], replSet: { count: 1, storageEngine: 'wiredTiger' } })
  await mongoose.connect(db.getUri())
  await Promise.all([User.init(), Booking.init(), ...Object.values(M).filter(m => m.init).map(m => m.init())])
  app = createApp()
  mother = await person('mother', 'Asha Verma', 'asha@care.test')
  expert = await person('expert', 'Dr Meera Rao', 'meera@care.test')
  other = await person('expert', 'Dr Nisha Shah', 'nisha@care.test')
  admin = await person('admin', 'Test Admin', 'admin@care.test')
  owner = await person('superadmin', 'Test Owner', 'owner@care.test')
  await M.Mother.create({ user: mother.id, coach: expert.id, consents: { terms: true, privacy: true, shareMedical: true }, credits: 10, plan: 'village', notificationPhone: '+919800000000' })
  service = await professional(expert, { isCoach: true })
  otherService = await professional(other)
  global.fetch = async (input, options) => String(input).includes('/freeBusy') ? Response.json({ calendars: { primary: { busy: [] } } })
    : String(input).includes('googleapis.com') ? new Response('{}', { status: 500 }) : originalFetch(input, options)
}, { timeout: 180000 })
after(async () => { global.fetch = originalFetch; await mongoose.disconnect(); await db?.stop() })

test('S1: renewing a session never uses up sign-in attempts', async () => {
  const one = createApp(), send = path => request(one).post('/api/auth/' + path).set('X-Forwarded-For', '10.9.9.9').set('Origin', 'http://localhost:5173')
  for (let i = 0; i < 45; i++) assert.notEqual((await send('refresh').send({})).status, 429)
  assert.notEqual((await send('login').send({ email: 'asha@care.test', password: 'wrong-password' })).status, 429)
})

test('S5: large bodies are refused unless a signed-in person is uploading a file', async () => {
  const big = { note: 'x'.repeat(3 * 1024 * 1024) }
  assert.equal((await request(app).post('/api/inquiries').send(big)).status, 413)
  assert.equal((await request(app).post('/api/care/documents').send(big)).status, 401)
  assert.notEqual((await as(mother, 'post', '/care/documents').send({ base64: 'a'.repeat(3 * 1024 * 1024), mime: 'image/png', name: 'a.png' })).status, 413)
})

test('S2: once a session has started only an administrator can cancel it', async () => {
  const b = await book(at(2, '09:00')); await toPast(b)
  ok(await as(mother, 'post', `/bookings/${b.id}/cancel`).send({ reason: 'Too late' }), 409)
  ok(await as(expert, 'post', `/bookings/${b.id}/cancel`).send({ reason: 'Too late' }), 409)
  ok(await as(admin, 'post', `/admin/bookings/${b.id}/cancel`).send({ reason: 'Never happened' }))
})

test('session tabs: finished times leave Upcoming, and rated sessions say so', async () => {
  const past = await book(at(2, '10:00')), ahead = await book(at(2, '11:00')); await toPast(past)
  const ids = body => body.items.map(x => x._id)
  const upcoming = ok(await as(mother, 'get', '/care/bookings?view=upcoming'))
  assert.ok(ids(upcoming).includes(ahead.id)); assert.ok(!ids(upcoming).includes(past.id))
  assert.ok(ids(ok(await as(mother, 'get', '/care/bookings?view=past'))).includes(past.id))
  assert.equal(ok(await as(expert, 'get', '/care/bookings?view=upcoming&summary=1')).summary.unfinished, 1)
  assert.ok(!ok(await as(mother, 'get', '/me/dashboard')).bookings.some(x => x._id === past.id))
  ok(await as(expert, 'post', `/bookings/${past.id}/complete-meet`))
  ok(await as(mother, 'post', `/bookings/${past.id}/review`).send({ stars: 4, text: 'Helpful' }))
  assert.equal(ok(await as(mother, 'get', '/care/bookings?view=past')).items.find(x => x._id === past.id).reviewed, true)
})

test('E3: an ended session can be closed even if its Meet link was never ready', async () => {
  const early = await book(at(2, '12:00'))
  ok(await as(expert, 'post', `/bookings/${early.id}/complete-meet`), 409)
  await toPast(early)
  assert.equal((await Booking.findById(early.id)).meeting.state, 'pending')
  ok(await as(expert, 'post', `/bookings/${early.id}/complete-meet`))
  const second = await book(at(2, '13:00')); await toPast(second)
  ok(await as(admin, 'post', `/admin/bookings/${second.id}/complete`).send({ reason: 'Expert confirmed by phone' }))
  assert.equal((await Booking.findById(second.id)).status, 'completed')
})

test('S3, E4, E5: a request opens no chat, only the mother picks a proposed time, and she gets a full day', async () => {
  await M.Thread.deleteMany({})
  const b = await createBooking(mother, { serviceId: service.id, mode: 'request', date: day(3), window: 'morning', paymentKind: 'paid', acceptedTerms: true, reason: 'Diet plan' })
  assert.equal(await M.Thread.countDocuments({ mother: mother.id }), 0)
  await Booking.updateOne({ _id: b.id }, { $set: { 'request.expiresAt': new Date(Date.now() + 10 * 60000) } })
  ok(await as(expert, 'post', `/bookings/${b.id}/propose`).send({ slots: [at(4, '14:00')] }))
  assert.ok((await Booking.findById(b.id)).request.expiresAt - Date.now() > 23 * HOUR)
  ok(await as(expert, 'post', `/bookings/${b.id}/accept`).send({ startAt: at(4, '16:00') }), 409)
  ok(await as(mother, 'post', `/bookings/${b.id}/choose`).send({ startAt: at(4, '14:00') }))
  assert.equal((await Booking.findById(b.id)).status, 'confirmed')
  assert.equal(await M.Thread.countDocuments({ mother: mother.id }), 1)
})

test('E1, E2: urgent check-ins name the mother, alert again when new, and stay until the expert follows up', async () => {
  const redFlags = ok(await as(mother, 'get', '/care/config')).redFlags
  const log = symptoms => as(mother, 'post', '/me/journal').send({ mood: 2, symptoms, note: '', shared: true })
  const flag = async () => ok(await as(expert, 'get', '/expert/attention')).items.filter(x => x.kind === 'checkin')
  ok(await log([redFlags[0]])); ok(await log([redFlags[0]]))
  assert.equal((await notices(expert, 'journal.redflag')).length, 1)
  ok(await log([redFlags[0], redFlags[1]]))
  const alerts = await notices(expert, 'journal.redflag')
  assert.equal(alerts.length, 2); assert.match(alerts[0].body, /Asha Verma/); assert.equal(alerts[0].payload.private, true)
  const entry = (await flag())[0]; assert.match(entry.detail, /Asha Verma/)
  const journal = await M.Journal.findOne({ mother: mother.id })
  ok(await as(mother, 'post', `/me/journal/${journal.id}/acknowledge`))
  assert.equal((await flag()).length, 1, 'her acknowledgement must not remove the follow-up')
  ok(await as(other, 'post', `/expert/attention/${journal.id}/followed-up`), 403)
  ok(await as(expert, 'post', `/expert/attention/${journal.id}/followed-up`))
  assert.equal((await flag()).length, 0)
  ok(await log([redFlags[0], redFlags[1]]))
  assert.equal((await flag()).length, 1); assert.equal((await notices(expert, 'journal.redflag')).length, 3)
})

test('A1, A7: a safety alert says whose chat it is, shows contacts, and can be closed', async () => {
  const thread = await M.Thread.findOne({ mother: mother.id, expert: expert.id })
  ok(await as(mother, 'post', `/threads/${thread.id}/messages`).send({ body: 'I want to die' }), 201)
  const [alert] = await notices(admin, 'chat.safety')
  assert.match(alert.body, /Asha Verma/); assert.match(alert.body, /Meera Rao/)
  const listed = ok(await as(admin, 'get', '/admin/care/moderation')).messages
  assert.equal(listed[0].motherName, 'Asha Verma')
  const detail = ok(await as(admin, 'get', '/admin/reported-messages/' + listed[0]._id))
  assert.equal(detail.mother.phone, '+919800000000'); assert.equal(detail.expert.name, 'Dr Meera Rao'); assert.equal(detail.sentBy, 'mother')
  const safety = async u => ok(await as(u, 'get', '/expert/attention')).items.filter(x => x.kind === 'safety')
  assert.equal((await safety(expert)).length, 1); assert.equal((await safety(other)).length, 0)
  const profile = await M.Expert.findOne({ user: other.id })
  ok(await as(admin, 'patch', `/admin/experts/${profile.id}/settings`).send({ safetyOnCall: true }))
  assert.equal((await safety(other)).length, 1)
  ok(await as(admin, 'patch', '/admin/reported-messages/' + listed[0]._id).send({ reason: 'Called her, she is safe' }))
  assert.equal(ok(await as(admin, 'get', '/admin/care/moderation')).messages.length, 0)
  assert.equal((await safety(other)).length, 0)
})

test('A6: commission, coach and intro call change without reopening the review', async () => {
  const profile = await M.Expert.findOne({ user: other.id }), path = `/admin/experts/${profile.id}/settings`
  ok(await as(admin, 'patch', path).send({ commissionPct: 15 }), 403)
  ok(await as(owner, 'patch', path).send({ commissionPct: 15, introCallDone: true }))
  const saved = await M.Expert.findById(profile.id)
  assert.equal(saved.commissionPct, 15); assert.equal(saved.verification.status, 'approved'); assert.equal(saved.accepting, true); assert.ok(saved.verification.introCallAt)
  const staff = await person('staff', 'Support Staff', 'staff@care.test', { adminPermissions: ['experts.read'] })
  ok(await as(staff, 'patch', path).send({ safetyOnCall: false }), 403)
  await User.updateOne({ _id: staff.id }, { $set: { adminPermissions: ['experts.review'] } })
  ok(await as(staff, 'patch', path).send({ safetyOnCall: false }))
})

test('A7: a removed review no longer counts in the rating', async () => {
  const review = await M.Review.findOne({ expert: expert.id })
  assert.equal((await M.Expert.findOne({ user: expert.id })).reviewCount, 1)
  ok(await as(admin, 'patch', '/admin/reviews/' + review.id).send({ status: 'removed', reason: 'Not about this session' }))
  const saved = await M.Expert.findOne({ user: expert.id })
  assert.equal(saved.reviewCount, 0); assert.equal(saved.rating, 0)
})

test('E9: an approved expert cannot rename herself; a mother still can', async () => {
  ok(await as(expert, 'patch', '/me').send({ name: 'Someone Else' }), 403)
  ok(await as(expert, 'patch', '/me').send({ name: 'Dr Meera Rao' }))
  ok(await as(mother, 'patch', '/me').send({ name: 'Asha V' }))
  await User.updateOne({ _id: mother.id }, { $set: { name: 'Asha Verma' } })
})

test('E10: saving a draft cannot hide a published note', async () => {
  const b = await Booking.findOne({ expert: expert.id, status: 'completed' })
  const note = { summary: 'Eat iron-rich food', recommendations: ['Spinach'], privateNotes: '', status: 'published' }
  ok(await as(expert, 'post', `/bookings/${b.id}/note`).send(note))
  ok(await as(expert, 'post', `/bookings/${b.id}/note`).send({ ...note, status: 'draft' }), 409)
  assert.equal((await M.Note.findOne({ booking: b.id })).status, 'published')
  ok(await as(expert, 'post', `/bookings/${b.id}/note`).send({ ...note, summary: 'Updated summary' }))
})

test('E11: a refused Google connection returns to the calendar page', async () => {
  const bad = await request(app).get('/api/expert/google/callback?state=nonsense&code=x')
  assert.equal(bad.status, 302); assert.match(bad.headers.location, /\/expert\/calendar\?calendar=error&reason=expired$/)
  const state = jwt.sign({ sub: expert.id, version: 0, purpose: 'google-calendar' }, process.env.JWT_SECRET)
  const refused = await request(app).get('/api/expert/google/callback?error=access_denied&state=' + state)
  assert.match(refused.headers.location, /reason=denied$/)
})

test('A4: a renewal upload reaches the reviewers', async () => {
  const file = await M.Document.create({ owner: expert.id, name: 'registration.pdf', mime: 'application/pdf', size: 10 })
  ok(await as(expert, 'post', '/expert/profile/credentials').send({ documentId: file.id, kind: 'registration', expiresOn: day(300) }), 201)
  const [alert] = await notices(admin, 'credential.submitted')
  assert.match(alert.body, /Meera Rao/)
  assert.equal(ok(await as(admin, 'get', '/admin/care/overview')).pendingDocuments, 1)
  const profile = await M.Expert.findOne({ user: expert.id })
  ok(await as(admin, 'patch', `/admin/experts/${profile.id}/documents/${file.id}`).send({ status: 'verified', reason: 'Checked on the register' }))
  assert.equal(ok(await as(admin, 'get', '/admin/care/overview')).pendingDocuments, 0)
})

test('A5, A9, S4: suspending warns mothers and hides the expert; reactivating never approves anyone', async () => {
  const b = await book(at(5, '09:00'))
  await M.Group.create({ host: expert.id, title: 'Antenatal circle', startAt: new Date(Date.now() + 9 * DAY), durationMin: 60, capacity: 5, priceInr: 0, status: 'live' })
  const status = value => as(admin, 'patch', `/admin/users/${expert.id}/status`).send({ status: value, reason: 'Complaint review' })
  const listed = async () => (await as(mother, 'get', '/experts?includeAvailability=false')).body.items.map(x => String(x.user._id))
  const suspended = ok(await status('suspended'))
  assert.ok(suspended.affected.some(x => x._id === b.id))
  assert.ok((await notices(mother, 'session.expert_unavailable')).length >= 1)
  assert.ok(!(await listed()).includes(expert.id))
  assert.equal(ok(await as(mother, 'get', '/groups')).items.length, 0)
  assert.ok(ok(await as(admin, 'get', '/admin/care/overview')).affectedSessions >= 1)
  const flagged = ok(await as(admin, 'get', '/admin/care/bookings?show=unavailable')).items
  assert.ok(flagged.some(x => x._id === b.id && x.expertUnavailable))
  ok(await status('active'))
  assert.equal((await fresh(expert)).status, 'active')
  assert.ok((await notices(mother, 'session.expert_available')).length >= 1)

  const applicant = await person('expert', 'New Applicant', 'new@care.test', { status: 'pending' })
  await M.Expert.create({ user: applicant.id, verification: { status: 'pending' } })
  const toggle = value => as(admin, 'patch', `/admin/users/${applicant.id}/status`).send({ status: value, reason: 'Testing access' })
  ok(await toggle('suspended')); ok(await toggle('active'))
  assert.equal((await fresh(applicant)).status, 'pending')
})

test('E6 and A5: a verdict records the intro call and lists sessions already booked', async () => {
  const b = await createBooking(mother, { serviceId: otherService.id, mode: 'instant', startAt: at(6, '09:00'), paymentKind: 'paid', acceptedTerms: true, reason: 'Second opinion' })
  const profile = await M.Expert.findOne({ user: other.id })
  await M.Expert.updateOne({ _id: profile.id }, { $unset: { 'verification.introCallAt': 1 } })
  const verdict = ok(await as(admin, 'patch', `/admin/experts/${profile.id}/verification`).send({ status: 'rejected', reason: 'Registration lapsed', reviewAttested: true, introCallDone: true }))
  assert.ok(verdict.affected.some(x => x._id === b.id))
  assert.ok((await M.Expert.findById(profile.id)).verification.introCallAt)
  assert.ok((await notices(mother, 'session.expert_unavailable')).some(n => n.payload.bookingId === b.id))
})

test('A10: the audit history says what each entry was about', async () => {
  const rows = ok(await as(owner, 'get', '/admin/care/audit?limit=100')).items
  assert.ok(await AuditLog.countDocuments())
  assert.ok(rows.some(r => /Meera Rao|Nisha Shah/.test(r.target)), JSON.stringify(rows.map(r => r.target)))
  const overview = ok(await as(owner, 'get', '/admin/care/overview'))
  assert.equal(overview.sessions, await Booking.countDocuments({ status: { $nin: ['expired', 'declined', 'cancelled', 'cancelled_by_mother', 'cancelled_by_expert', 'cancelled_by_admin'] } }))
  assert.equal(overview.pendingExperts, await M.Expert.countDocuments({ 'verification.status': 'pending' }))
  assert.equal(ok(await as(admin, 'get', '/admin/care/experts?group=approved')).counts.pending, overview.pendingExperts)
})

test('E7: an expert can pause and remove her own services, and booked ones stay on record', async () => {
  const owner3 = await person('expert', 'Dr Kavya Iyer', 'kavya@care.test')
  const booked = await professional(owner3)
  const spare = ok(await as(owner3, 'post', '/expert/services').send({ type: 'nutrition', title: 'Short check-in', durationMin: 30, priceInr: 800 })).service
  const fields = { id: spare._id, type: 'nutrition', title: 'Short check-in', durationMin: 30, priceInr: 900 }
  assert.equal(ok(await as(owner3, 'post', '/expert/services').send({ ...fields, active: false })).service.active, false)
  const stranger = await person('expert', 'Dr Tara Sen', 'tara@care.test')
  await professional(stranger)
  assert.equal((await as(stranger, 'delete', `/expert/services/${spare._id}`)).status, 404)
  ok(await as(owner3, 'delete', `/expert/services/${spare._id}`))
  assert.equal(await M.Service.exists({ _id: spare._id }), null)
  await Booking.collection.insertOne({ mother: mother._id, expert: owner3._id, service: booked._id, status: 'completed' })
  ok(await as(owner3, 'delete', `/expert/services/${booked.id}`))
  assert.equal((await M.Service.findById(booked.id)).active, false)
  assert.ok(!ok(await as(owner3, 'get', '/expert/profile')).services.some(s => s._id === booked.id))
})

test('A3: the admin can find one account by part of its name or email', async () => {
  await person('mother', 'Zoya Khanna (test)', 'zoya.k@care.test')
  for (const q of ['zoya', 'ZOYA.K@', 'khanna (te']) assert.deepEqual(ok(await as(admin, 'get', '/admin/care/users?q=' + encodeURIComponent(q))).items.map(u => u.email), ['zoya.k@care.test'])
  assert.equal(ok(await as(admin, 'get', '/admin/care/users?q=' + encodeURIComponent('.*'))).total, 0)
  assert.ok(ok(await as(admin, 'get', '/admin/care/users')).total > 1)
})

test('admin account details: everything operational, nothing medical', async () => {
  await M.Mother.updateOne({ user: mother.id }, { $set: { stage: 'pregnant', medicalCipher: 'secret-medical', consents: { terms: true, privacy: true, shareMedical: true } } })
  await User.updateOne({ _id: mother.id }, { $set: { 'profile.context': 'private note about my health' } })
  const seen = ok(await as(admin, 'get', `/admin/care/users/${mother.id}`))
  assert.equal(seen.account.email, 'asha@care.test')
  assert.equal(seen.account.phone, '+919800000000')
  assert.equal(seen.mother.stage, 'pregnant')
  assert.ok(seen.sessions.total >= 1)
  const text = JSON.stringify(seen)
  for (const hidden of ['secret-medical', 'private note', 'passwordHash', 'medicalCipher']) assert.ok(!text.includes(hidden), hidden)
  assert.ok(await M.AccessLog.exists({ actor: admin.id, mother: mother.id, resource: 'admin-account-view' }))

  const pro = ok(await as(admin, 'get', `/admin/care/users/${expert.id}`))
  assert.equal(pro.account.role, 'expert')
  assert.ok(pro.expert.services.length >= 1)
  assert.equal(pro.expert.verification.status, 'approved')
  assert.equal(pro.mother, null)
  for (const hidden of ['googleCipher', 'accessToken', '"bank"']) assert.ok(!JSON.stringify(pro).includes(hidden), hidden)

  ok(await as(admin, 'get', `/admin/care/users/${owner.id}`), 404)
  ok(await as(mother, 'get', `/admin/care/users/${expert.id}`), 403)
  const staff = await person('staff', 'Desk Person', 'desk@care.test', { adminPermissions: ['users.read'] })
  const limited = ok(await as(staff, 'get', `/admin/care/users/${expert.id}`))
  assert.equal(limited.expert, null)
  assert.equal(limited.sessions, null)
})

test('overview counts every verified expert, not only those taking bookings', async () => {
  const before = ok(await as(owner, 'get', '/admin/care/overview'))
  await M.Expert.updateOne({ user: expert.id }, { $set: { accepting: false } })
  const after = ok(await as(owner, 'get', '/admin/care/overview'))
  assert.equal(after.experts, before.experts)
  assert.equal(after.expertsOnWebsite, before.expertsOnWebsite)
  assert.equal(after.expertsAccepting, before.expertsAccepting - 1)
  assert.ok(after.experts >= after.expertsOnWebsite)
  await M.Expert.updateOne({ user: expert.id }, { $set: { accepting: true } })
})

test('a verified expert can save her phone number without changing her name', async () => {
  const expert = await person('expert', 'Dr Farah Khan', 'farah@care.test')
  await professional(expert)
  const name = expert.name
  ok(await as(expert, 'patch', '/me').send({ name, phone: '+91 98765 43210' }))
  assert.equal((await fresh(expert)).notificationPhone, '+919876543210')
  assert.equal(ok(await as(expert, 'get', '/me/notification-preferences')).phone, '+919876543210')
  ok(await as(expert, 'patch', '/me').send({ name, phone: '12345' }), 400)
  ok(await as(expert, 'patch', '/me').send({ name }))
  assert.equal((await fresh(expert)).notificationPhone, '+919876543210')
  ok(await as(expert, 'patch', '/me').send({ name: 'Someone Else' }), 403)
})
