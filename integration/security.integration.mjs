// Security audit: each test attacks the running API the way a hostile user would.
import { before, after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import request from 'supertest'
import mongoose from 'mongoose'
import jwt from 'jsonwebtoken'
import sharp from 'sharp'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { completeFields } from '../test/complete-profile.js'
import { createApp } from '../src/app.js'
import User from '../src/models/User.js'
import Booking from '../src/models/Booking.js'
import * as M from '../src/care/models.js'
import { encrypt } from '../src/care/security.js'
import { createBooking } from '../src/care/booking.js'
import { permissionForAdminRequest, ADMIN_PERMISSION_KEYS } from '../src/services/admin-permissions.js'
import { ACCESS_CLAIMS } from '../src/services/tokens.js'
// These tests cover the Google features, which are off unless switched on.
process.env.GOOGLE_ENABLED = 'true'

let db, app, mother, intruder, expert, rival, admin, staff, service, ip = 0
const originalFetch = global.fetch
const DAY = 24 * 3600000
const PASSWORD = 'Correct-Horse-9'
const day = n => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(Date.now() + n * DAY))
const at = (n, time) => `${day(n)}T${time}:00+05:30`
const token = u => jwt.sign({ sub: u.id, purpose: 'access', version: u.tokenVersion || 0 }, process.env.JWT_SECRET, { expiresIn: '15m', ...ACCESS_CLAIMS })
const nextIp = () => `10.1.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`
const anon = (method, path, from = nextIp()) => request(app)[method]('/api' + path).set('X-Forwarded-For', from)
const as = (u, method, path, from) => anon(method, path, from).set('Authorization', 'Bearer ' + token(u))
const ok = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body }
const denied = (res, label = '') => assert.ok([401, 403, 404].includes(res.status), `${label} expected to be refused, got ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`)
const book = (startAt, extra = {}) => createBooking(mother, { serviceId: service.id, mode: 'instant', startAt, paymentKind: 'paid', acceptedTerms: true, reason: 'Nutrition advice', ...extra })

let passwordHash
async function person(role, name, email, extra = {}) {
  return User.create({ name, email, role, passwordHash, emailVerified: true, verificationMethod: 'admin', status: 'active', profile: { completed: true }, ...extra })
}
async function professional(user) {
  await M.Expert.create({
    ...completeFields(user.id, { serviceTypes: ['nutrition'] }), accepting: true, verification: { status: 'approved', documents: [] },
    googleCipher: encrypt({ calendarId: 'test', accessToken: 'test', expiresAt: Date.now() + 30 * DAY }),
  })
  await M.Availability.create({ expert: user.id, weekly: Array.from({ length: 7 }, (_, dow) => ({ dow, start: '08:00', end: '20:00' })), minNoticeH: 0, maxPerDay: 20 })
  return M.Service.create({ expert: user.id, type: 'nutrition', title: 'Nutrition session', durationMin: 45, priceInr: 1200 })
}

before(async () => {
  delete process.env.RAZORPAY_KEY_ID
  delete process.env.RAZORPAY_KEY_SECRET
  process.env.NODE_ENV = 'development'
  process.env.CARE_MOCK_PAYMENTS = 'true'
  process.env.JWT_SECRET = 'security-audit-secret-with-32-characters!'
  process.env.CLIENT_URL = 'http://localhost:5173'
  process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec-test'
  process.env.DAILY_WEBHOOK_SECRET = Buffer.from('daily-test').toString('base64')
  db = await MongoMemoryReplSet.create({ binary: { version: '7.0.14' }, instanceOpts: [{ args: (process.platform === 'win32' ? [] : ['--nounixsocket']) }], replSet: { count: 1, storageEngine: 'wiredTiger' } })
  await mongoose.connect(db.getUri())
  app = createApp()
  await Promise.all(Object.values(mongoose.models).map(m => m.init()))
  passwordHash = await User.hashPassword(PASSWORD)
  mother = await person('mother', 'Asha <img src=x onerror=alert(1)>', 'asha@sec.test')
  intruder = await person('mother', 'Intruder', 'intruder@sec.test')
  expert = await person('expert', 'Dr Meera Rao', 'meera@sec.test')
  rival = await person('expert', 'Dr Nisha Shah', 'nisha@sec.test')
  admin = await person('admin', 'Test Admin', 'admin@sec.test', { adminUsername: 'boss', envManagedAdmin: true })
  await person('superadmin', 'Test Owner', 'owner@sec.test')
  staff = await person('staff', 'Desk Staff', 'staff@sec.test', { adminUsername: 'desk', adminPermissions: ['bookings.manage'] })
  await M.Mother.create({ user: mother.id, coach: expert.id, consents: { terms: true, privacy: true, shareMedical: true }, credits: 10, plan: 'village' })
  await M.Mother.create({ user: intruder.id, coach: rival.id, consents: { terms: true, privacy: true }, credits: 0 })
  service = await professional(expert)
  await professional(rival)
  global.fetch = async (input, options) => String(input).includes('/freeBusy') ? Response.json({ calendars: { primary: { busy: [] } } })
    : String(input).includes('googleapis.com') ? new Response('{}', { status: 500 }) : originalFetch(input, options)
}, { timeout: 180000 })
after(async () => { global.fetch = originalFetch; await mongoose.disconnect(); await db?.stop() })

// ---------------------------------------------------------------- 1. XSS
test('1 XSS: a script in a user name is escaped in the downloadable HTML receipt', async () => {
  const b = await book(at(3, '09:00'))
  await Booking.updateOne({ _id: b.id }, { $set: { 'payment.captured': true, 'payment.kind': 'paid', 'payment.amount': 1200 } })
  const receipt = ok(await as(mother, 'get', `/bookings/${b.id}/receipt`))
  const html = Buffer.from(receipt.base64, 'base64').toString('utf8')
  assert.ok(!html.includes('<img src=x'), 'raw markup must not appear')
  assert.ok(html.includes('&lt;img src=x'))
})

// ---------------------------------------------------------------- 2. IDOR
test('2 IDOR: another customer or expert cannot read or change a booking, chat or file by id', async () => {
  const b = await book(at(3, '11:00'))
  await Booking.updateOne({ _id: b.id }, { $set: { 'payment.captured': true, 'payment.kind': 'paid' } })
  denied(await as(intruder, 'get', `/bookings/${b.id}/receipt`), 'receipt')
  denied(await as(intruder, 'post', `/bookings/${b.id}/cancel`).send({ reason: 'not mine' }), 'cancel')
  denied(await as(intruder, 'patch', `/me/bookings/${b.id}/cancel`).send({ reason: 'not mine' }), 'cancel (me)')
  denied(await as(intruder, 'post', `/bookings/${b.id}/reschedule`).send({ startAt: at(4, '11:00') }), 'reschedule')
  denied(await as(intruder, 'get', `/bookings/${b.id}/join-token`), 'join')
  denied(await as(rival, 'post', `/bookings/${b.id}/note`).send({ summary: 'injected note', status: 'published' }), 'note')
  denied(await as(rival, 'get', `/expert/clients/${mother.id}`), 'client file')
  denied(await as(rival, 'get', `/clients/${mother.id}/notes`), 'client notes')

  const thread = await M.Thread.findOneAndUpdate({ mother: mother.id, expert: expert.id }, { $set: { closesAt: new Date(Date.now() + DAY) } }, { upsert: true, returnDocument: 'after' })
  denied(await as(intruder, 'get', `/threads/${thread.id}/messages`), 'read chat')
  denied(await as(rival, 'post', `/threads/${thread.id}/messages`).send({ text: 'hi' }), 'write chat')

  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#fff' } }).png().toBuffer()
  const uploaded = ok(await as(mother, 'post', '/care/documents').send({ name: 'scan.png', mime: 'image/png', base64: png.toString('base64') }), 201)
  const fileId = uploaded.document?._id || uploaded.documentId || uploaded.id || uploaded._id
  assert.ok(fileId, 'upload returns an id: ' + JSON.stringify(uploaded))
  denied(await as(intruder, 'get', `/care/documents/${fileId}`), 'document')

  const note = await M.Notification.create({ user: mother.id, title: 'x', body: 'y', type: 'z' })
  await as(intruder, 'patch', `/me/notifications/${note.id}`)
  assert.equal((await M.Notification.findById(note.id)).readAt ?? null, null)
})

test('2 IDOR: only the two people on a review can report it', async () => {
  const review = await M.Review.create({ booking: new mongoose.Types.ObjectId(), mother: mother.id, expert: expert.id, stars: 5, text: 'Great' })
  for (const stranger of [intruder, rival]) {
    denied(await as(stranger, 'post', `/reviews/${review.id}/report`).send({ reason: 'spam' }), 'stranger report')
    assert.ok(!(await M.Review.findById(review.id)).reportReason, 'a stranger must not be able to write on the review')
  }
  ok(await as(expert, 'post', `/reviews/${review.id}/report`).send({ reason: 'abusive wording' }))
  assert.equal((await M.Review.findById(review.id)).reportReason, 'abusive wording')
})

// ---------------------------------------------------------------- 3. Admin routes
function adminRoutes() {
  const found = [{ method: 'post', path: '/admin/care/content/images' }]
  const read = file => readFileSync(new URL(file, import.meta.url), 'utf8')
  for (const dir of ['../src/care/', '../src/content/'])
    for (const name of readdirSync(new URL(dir, import.meta.url)).filter(n => n.endsWith('.js')))
      for (const m of read(dir + name).matchAll(/router\.(get|post|put|patch|delete)\(\s*'(\/admin\/[^']*)'/g)) found.push({ method: m[1], path: m[2] })
  for (const m of read('../src/routes/admin.routes.js').matchAll(/router\.(get|post|put|patch|delete)\(\s*'(\/[^']*)'/g))
    found.push({ method: m[1], path: '/admin' + m[2], mounted: m[2] })
  return found
}
const concrete = path => path.replace(':resource', 'users').replace(/:[A-Za-z]+/g, '507f1f77bcf86cd799439011')

test('3 Admin: every admin API refuses visitors, customers and experts', async () => {
  const routes = adminRoutes()
  assert.ok(routes.length > 40, `found only ${routes.length} admin routes`)
  for (const { method, path } of routes) {
    const url = concrete(path)
    assert.equal((await anon(method, url).send({})).status, 401, `${method} ${url} without sign-in`)
    for (const user of [mother, expert]) assert.equal((await as(user, method, url).send({})).status, 403, `${method} ${url} as ${user.role}`)
  }
})

test('3 Admin: changing the letter case or adding a slash never changes the staff permission needed', () => {
  for (const { method, path, mounted } of adminRoutes()) {
    const url = concrete(mounted || path)
    const expected = permissionForAdminRequest(method, url)
    const variants = [url.toUpperCase(), url + '/', url.replace(/\/([a-z])/g, (_, c) => '/' + c.toUpperCase()),
      ...url.split('/').map((part, i, all) => /^[a-z-]+$/.test(part) ? all.map((p, j) => j === i ? p.toUpperCase() : p).join('/') : null).filter(Boolean)]
    for (const variant of variants) assert.equal(permissionForAdminRequest(method, variant), expected, `${method} ${variant}`)
  }
  assert.ok(ADMIN_PERMISSION_KEYS.includes('payments.refund'))
})

test('3 Admin: staff without the refund permission cannot refund by writing the address in capitals', async () => {
  const b = await book(at(5, '09:00'), { paymentKind: 'credit' })
  const before = (await M.Mother.findOne({ user: mother.id })).credits
  for (const path of [`/admin/bookings/${b.id}/refund`, `/admin/bookings/${b.id}/Refund`, `/admin/bookings/${b.id}/REFUND/`, `/ADMIN/BOOKINGS/${b.id}/REFUND`])
    assert.equal((await as(staff, 'post', path).send({ fraction: 1, reason: 'not allowed' })).status, 403, path)
  assert.ok(!(await Booking.findById(b.id)).payment.refunded)
  assert.equal((await M.Mother.findOne({ user: mother.id })).credits, before)
})

// ---------------------------------------------------------------- 6. Mass assignment
test('6 Mass assignment: signup and profile requests cannot set role, admin rights or credits', async () => {
  const extra = { role: 'superadmin', isAdmin: true, credits: 9999, adminPermissions: ['payments.refund'], emailVerified: true, status: 'active', plan: 'premium' }
  ok(await anon('post', '/auth/register').send({ name: 'Mallory', email: 'mallory@sec.test', password: PASSWORD, confirmPassword: PASSWORD, acceptTerms: true, ...extra }), 201)
  const made = await User.findOne({ email: 'mallory@sec.test' })
  assert.equal(made.role, 'mother'); assert.equal(made.emailVerified, false); assert.equal(made.adminPermissions?.length || 0, 0)
  assert.equal((await M.Mother.findOne({ user: made.id }))?.credits || 0, 0)

  await as(mother, 'patch', '/me').send({ name: 'Asha', ...extra, credits: 9999 })
  await as(mother, 'put', '/me/care-profile').send({ stage: 'ttc', consents: { terms: true, privacy: true }, ...extra, goodwillInr: 5000 })
  await as(mother, 'patch', '/me/journey').send({ stage: 'Planning pregnancy', ...extra })
  const after = await User.findById(mother.id), record = await M.Mother.findOne({ user: mother.id })
  assert.equal(after.role, 'mother'); assert.equal(after.adminPermissions?.length || 0, 0)
  assert.ok(record.credits <= 10); assert.equal(record.plan, 'village'); assert.equal(record.goodwillInr, 0)
})

// ---------------------------------------------------------------- 7. Prices
test('7 Prices: the amount always comes from the server, whatever the request says', async () => {
  process.env.RAZORPAY_KEY_ID = 'rzp_test_x'; process.env.RAZORPAY_KEY_SECRET = 'secret'
  try {
    const body = { serviceId: service.id, mode: 'instant', startAt: at(6, '09:00'), acceptedTerms: true, reason: 'Nutrition advice', amount: 1, priceInr: 1, status: 'confirmed', payment: { amount: 1, status: 'captured', captured: true } }
    const made = ok(await as(mother, 'post', '/bookings').send({ ...body, paymentKind: 'paid' }), 201)
    assert.equal(made.booking.payment.amount, 1200); assert.equal(made.booking.status, 'held'); assert.ok(!made.booking.payment.captured)
    for (const paymentKind of ['welcome', 'bypass', 'free'])
      assert.equal((await as(mother, 'post', '/bookings').send({ ...body, startAt: at(6, '12:00'), paymentKind })).status, 400, paymentKind)
  } finally { delete process.env.RAZORPAY_KEY_ID; delete process.env.RAZORPAY_KEY_SECRET }
})

// ---------------------------------------------------------------- 8. Webhooks
test('8 Webhooks: unsigned, wrongly signed and stale calls are refused', async () => {
  const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_1', order_id: 'order_1', amount: 100, currency: 'INR' } } } })
  const razor = signature => { const r = anon('post', '/webhooks/razorpay').set('Content-Type', 'application/json'); if (signature) r.set('x-razorpay-signature', signature); return r.send(body) }
  assert.equal((await razor()).status, 401)
  assert.equal((await razor('0'.repeat(64))).status, 401)
  assert.equal((await razor(createHmac('sha256', 'wrong').update(body).digest('hex'))).status, 401)
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET; delete process.env.RAZORPAY_WEBHOOK_SECRET
  try { assert.equal((await razor(createHmac('sha256', '').update(body).digest('hex'))).status, 401) } finally { process.env.RAZORPAY_WEBHOOK_SECRET = secret }

  assert.equal((await anon('post', '/webhooks/video').set('Content-Type', 'application/json').send('{}')).status, 401)
  const stale = String(Math.floor(Date.now() / 1000) - 3600)
  const sig = createHmac('sha256', Buffer.from(process.env.DAILY_WEBHOOK_SECRET, 'base64')).update(stale + '.{}').digest('base64')
  assert.equal((await anon('post', '/webhooks/video').set('Content-Type', 'application/json').set('x-webhook-signature', sig).set('x-webhook-timestamp', stale).send('{}')).status, 401)
})

// ---------------------------------------------------------------- 10. Quantities
test('10 Quantities: negative, fractional or absurd numbers are refused', async () => {
  const group = extra => as(expert, 'post', '/expert/groups').send({ title: 'Circle', startAt: at(9, '10:00'), durationMin: 60, capacity: 20, priceInr: 500, ...extra })
  for (const bad of [{ priceInr: -1 }, { priceInr: 'Infinity' }, { priceInr: 1e12 }, { priceInr: 99.999 }, { priceInr: null }, { capacity: 0 }, { capacity: -5 }, { capacity: 2.5 }, { durationMin: -30 }, { durationMin: 30.5 }, { durationMin: 0 }])
    assert.equal((await group(bad)).status, 400, JSON.stringify(bad))
  ok(await group({}), 201)
  ok(await group({ priceInr: 0 }), 201)
})

// ---------------------------------------------------------------- 11. Guessing passwords and codes
const signIn = (email, password, from) => anon('post', '/auth/login', from).send({ email, password })
const newCustomer = email => person('mother', 'Guess Target', email)

test('11 Lockout: five wrong passwords lock that account for this address, even for the right password', async () => {
  await newCustomer('target1@sec.test')
  for (let i = 0; i < 5; i++) assert.equal((await signIn('target1@sec.test', 'nope-nope-' + i, '10.7.0.1')).status, 401)
  assert.equal((await signIn('target1@sec.test', PASSWORD, '10.7.0.1')).status, 429)
  assert.equal((await signIn('TARGET1@SEC.TEST', PASSWORD, '10.7.0.1')).status, 429)
  ok(await signIn('target1@sec.test', PASSWORD, '10.7.0.2')) // the real owner elsewhere is not locked out
})

test('11 Lockout: rotating addresses does not help, and a password reset unlocks', async () => {
  const target = await newCustomer('target2@sec.test')
  const statuses = []
  for (let i = 0; i < 20; i++) statuses.push((await signIn('target2@sec.test', 'nope-nope-' + i)).status)
  assert.deepEqual([...new Set(statuses)], [401])
  assert.equal((await signIn('target2@sec.test', PASSWORD)).status, 429)
  const resetToken = 'a'.repeat(64)
  const { sha256 } = await import('../src/services/tokens.js')
  await User.updateOne({ _id: target.id }, { $set: { resetTokenHash: sha256(resetToken), resetTokenExpires: new Date(Date.now() + 60000) } })
  ok(await anon('post', '/auth/reset-password').send({ token: resetToken, password: 'Brand-new-pass-7', confirmPassword: 'Brand-new-pass-7' }))
  ok(await signIn('target2@sec.test', 'Brand-new-pass-7'))
})

test('11 Lockout: simultaneous guesses cannot slip past, and unknown emails look the same', async () => {
  await newCustomer('target3@sec.test')
  const burst = await Promise.all(Array.from({ length: 12 }, (_, i) => signIn('target3@sec.test', 'burst-guess-' + i, '10.7.3.1')))
  assert.equal(burst.filter(r => r.status === 401).length, 5, burst.map(r => r.status).join())
  assert.equal(burst.filter(r => r.status === 429).length, 7)
  for (let i = 0; i < 5; i++) assert.equal((await signIn('nobody@sec.test', 'nope-nope-' + i, '10.7.3.2')).status, 401)
  assert.equal((await signIn('nobody@sec.test', PASSWORD, '10.7.3.2')).status, 429)
})

test('11 Lockout: admin sign-in, password change and the expert form are limited too', async () => {
  const desk = (password, from = '10.7.4.1') => anon('post', '/auth/admin/login', from).send({ username: 'desk', password })
  for (let i = 0; i < 5; i++) assert.equal((await desk('nope-nope-' + i)).status, 401)
  assert.equal((await desk(PASSWORD)).status, 429)

  const changer = await newCustomer('target4@sec.test')
  const change = currentPassword => as(changer, 'post', '/me/password', '10.7.4.2').send({ currentPassword, newPassword: 'Another-pass-11' })
  for (let i = 0; i < 5; i++) assert.equal((await change('nope-nope-' + i)).status, 400)
  assert.equal((await change(PASSWORD)).status, 429)

  await person('expert', 'Half Finished', 'half@sec.test', { status: 'pending' })
  const apply = password => anon('post', '/expert/apply', '10.7.4.3').send({ name: 'Half Finished', email: 'half@sec.test', password, acceptTerms: true, headline: 'Coach', city: 'Delhi', languages: ['Hindi'], registration: 'REG123', yearsExp: 3, bio: 'Experienced.', serviceTypes: ['nutrition'] })
  // Wrong passwords get the same answer as a new application and change nothing; after five, even the right
  // one does not resume until the 15 minutes pass.
  for (let i = 0; i < 5; i++) assert.equal((await apply('nope-nope-' + i)).status, 201)
  assert.equal((await apply(PASSWORD)).status, 201)
  const half = await User.findOne({ email: 'half@sec.test' })
  assert.equal(await M.Expert.countDocuments({ user: half.id }), 0, 'the unfinished application was not taken over')
  assert.equal((await anon('post', '/auth/login', '10.7.4.3').send({ email: 'half@sec.test', password: PASSWORD })).status, 429)
})

test('11 Codes: an email code dies after five wrong tries, and reset links are not re-sent within a minute', async () => {
  const user = await person('mother', 'Code Target', 'code@sec.test', { emailVerified: false, verificationMethod: null })
  const { challengeFor, otpDigest } = await import('../src/services/verification.js')
  await User.updateOne({ _id: user.id }, { $set: { otpHash: otpDigest(user.id, '424242'), otpExpires: new Date(Date.now() + 600000), otpAttempts: 0 } })
  const challenge = challengeFor(await User.findById(user.id))
  const confirm = code => anon('post', '/auth/verification/confirm').send({ challenge, code })
  for (let i = 0; i < 5; i++) assert.equal((await confirm('10000' + i)).status, 400)
  assert.equal((await confirm('424242')).status, 400)

  await newCustomer('forgot@sec.test')
  const forgot = () => anon('post', '/auth/forgot-password').send({ email: 'forgot@sec.test' })
  const stored = async () => (await User.findOne({ email: 'forgot@sec.test' }).select('+resetTokenHash')).resetTokenHash
  ok(await forgot()); const first = await stored()
  ok(await forgot()); assert.equal(await stored(), first)
})

// ---------------------------------------------------------------- 12. Injection
test('12 Injection: database operators sent as input do nothing', async () => {
  for (const body of [{ email: { $ne: null }, password: { $ne: null } }, { email: 'asha@sec.test', password: { $gt: '' } }])
    assert.equal((await anon('post', '/auth/login').send(body)).status, 400)
  assert.equal((await anon('post', '/auth/admin/login').send({ username: { $gt: '' }, password: PASSWORD })).status, 400)
  assert.equal((await anon('post', '/auth/reset-password').send({ token: { $ne: null }, password: 'Whatever-123', confirmPassword: 'Whatever-123' })).status, 400)
  const mine = ok(await as(intruder, 'get', '/care/bookings?status[$ne]=x'))
  assert.equal(mine.items.length, 0)
  const repeated = await as(intruder, 'get', '/care/bookings?status=confirmed&status=held')
  assert.equal(repeated.status, 200); assert.equal(repeated.body.items.length, 0)
  ok(await anon('get', '/content/blog?q=' + encodeURIComponent('.*(')))
  ok(await as(admin, 'get', '/admin/care/users?q=' + encodeURIComponent('(a+)+$')))
  assert.equal((await as(admin, 'post', '/admin/bookings').send({ customerId: { $ne: null } })).status, 400)
})

// ---------------------------------------------------------------- 14. Uploads
test('14 Uploads: wrong type, disguised content and oversize files are refused', async () => {
  const send = (mime, buffer, name = 'a.png') => as(mother, 'post', '/care/documents').send({ name, mime, base64: buffer.toString('base64') })
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  assert.equal((await send('image/svg+xml', svg, 'a.svg')).status, 415)
  assert.equal((await send('text/html', Buffer.from('<script>alert(1)</script>'), 'a.html')).status, 415)
  assert.equal((await send('image/png', Buffer.from('<script>alert(1)</script>'))).status, 400)
  assert.equal((await send('image/png', Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('<?php echo 1; ?>')]))).status >= 400, true)
  assert.equal((await send('image/jpeg', Buffer.alloc(10 * 1024 * 1024 + 1, 0xff))).status, 400)
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).png().toBuffer()
  const made = ok(await send('image/png', png, '../../evil.php'), 201)
  const saved = await M.Document.findById(made.document?._id || made.documentId || made.id || made._id)
  assert.match(saved.name, /\.jpg$/); assert.ok(!/[\\/]/.test(saved.name))
})
