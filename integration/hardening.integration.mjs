// Production-hardening checks: second sign-in step, sessions, step-up, approval limits, password rules,
// input guards, uploads, webhooks, live connections, deny-by-default and concurrent requests.
import { before, after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import request from 'supertest'
import mongoose from 'mongoose'
import jwt from 'jsonwebtoken'
import { io as connectSocket } from 'socket.io-client'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { completeFields } from '../test/complete-profile.js'
import { createApp } from '../src/app.js'
import User from '../src/models/User.js'
import Booking from '../src/models/Booking.js'
import AuditLog from '../src/models/AuditLog.js'
import * as M from '../src/care/models.js'
import { encrypt, decrypt, encryptBuffer, decryptBuffer, signAccessToken } from '../src/care/security.js'
import { createBooking } from '../src/care/booking.js'
import { tickJobs } from '../src/care/jobs.js'
import { attachRealtime, disconnectUser, emitUser } from '../src/care/realtime.js'
import { totpAt, currentStep } from '../src/services/totp.js'
import { SecurityEvent } from '../src/services/security-log.js'
import { isCommonPassword, isBreachedPassword } from '../src/services/passwords.js'
import { configurationWarnings } from '../src/config/security-checks.js'
import { rotateHealthKey } from '../src/scripts/rotate-health-key.js'
import { ACCESS_CLAIMS } from '../src/services/tokens.js'

import authRoutes from '../src/routes/auth.routes.js'
import mfaRoutes from '../src/routes/mfa.routes.js'
import adminRoutes from '../src/routes/admin.routes.js'
import customerRoutes from '../src/routes/customer.routes.js'
import publicRoutes from '../src/routes/public.routes.js'
import contentRoutes from '../src/routes/content.routes.js'
import articleRoutes from '../src/content/routes.js'
import careRoutes from '../src/care/routes.js'
import enhancementRoutes from '../src/care/enhancements.js'
import featureV2Routes from '../src/care/feature-v2.js'
import onboardingRoutes from '../src/care/onboarding.js'
import documentRoutes from '../src/care/documents.js'
import groupRoutes from '../src/care/groups.js'
import receiptRoutes from '../src/care/receipts.js'
import channelRoutes from '../src/care/channels.js'
import googleRoutes from '../src/care/google.js'
import expertPhotoRoutes from '../src/care/expert-photo.js'
// These tests cover the Google features, which are off unless switched on.
process.env.GOOGLE_ENABLED = 'true'

let db, app, mother, second, expert, boss, desk, service, ip = 0
const originalFetch = global.fetch
const DAY = 24 * 3600000
const PASSWORD = 'Meadow-Lantern-42'
const ORIGIN = 'http://localhost:5173'
const day = n => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(Date.now() + n * DAY))
const at = (n, time) => `${day(n)}T${time}:00+05:30`
const nextIp = () => `10.2.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`
const anon = (method, path, from = nextIp()) => request(app)[method]('/api' + path).set('X-Forwarded-For', from)
const bearer = token => ({ Authorization: 'Bearer ' + token })
const tokenFor = (user, options = {}) => signAccessToken(user, { sid: 'test', mfa: true, ...options })
const as = (user, method, path, options) => anon(method, path).set(bearer(tokenFor(user, options)))
const ok = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body }
const cookieOf = (res, name) => (res.headers['set-cookie'] || []).map(c => c.split(';')[0]).find(c => c.startsWith(name + '='))
const refresh = (cookie, portal = 'admin') => anon('post', '/auth/refresh').set('Cookie', cookie).set('Origin', ORIGIN).set('X-Garbhika-Portal', portal).send({})
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

let passwordHash
async function person(role, name, email, extra = {}) {
  return User.create({ name, email, role, passwordHash, emailVerified: true, verificationMethod: 'admin', status: 'active', profile: { completed: true }, ...extra })
}
// A code for the current 30-second window, as the authenticator app would show it.
async function freshCode(userId, secret) {
  await User.updateOne({ _id: userId }, { $unset: { mfaLastStep: 1 } })
  return totpAt(secret, currentStep())
}
const adminPassword = (username, password = PASSWORD) => anon('post', '/auth/admin/login').send({ username, password })
async function enrol(username) {
  const first = ok(await adminPassword(username))
  const setup = ok(await anon('post', '/auth/mfa/enroll/start').send({ challenge: first.challenge }))
  const res = await anon('post', '/auth/mfa/enroll/confirm').send({ challenge: first.challenge, code: totpAt(setup.secret, currentStep()) })
  return { secret: setup.secret, res, body: ok(res) }
}

before(async () => {
  process.env.NODE_ENV = 'development'
  process.env.ADMIN_MFA = 'required'
  process.env.CARE_MOCK_PAYMENTS = 'true'
  process.env.JWT_SECRET = 'hardening-suite-secret-with-32-characters!'
  process.env.HEALTH_DATA_KEY = '11'.repeat(32)
  process.env.CLIENT_URL = ORIGIN
  process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec-test'
  process.env.DAILY_WEBHOOK_SECRET = Buffer.from('daily-test').toString('base64')
  delete process.env.RAZORPAY_KEY_ID
  delete process.env.RAZORPAY_KEY_SECRET
  db = await MongoMemoryReplSet.create({ binary: { version: '7.0.14' }, instanceOpts: [{ args: (process.platform === 'win32' ? [] : ['--nounixsocket']) }], replSet: { count: 1, storageEngine: 'wiredTiger' } })
  await mongoose.connect(db.getUri())
  app = createApp()
  await Promise.all(Object.values(mongoose.models).map(m => m.init()))
  passwordHash = await User.hashPassword(PASSWORD)
  mother = await person('mother', 'Asha Verma', 'asha@hard.test')
  second = await person('mother', 'Second Mother', 'second@hard.test')
  expert = await person('expert', 'Dr Meera Rao', 'meera@hard.test')
  boss = await person('superadmin', 'Test Owner', 'boss@hard.test', { adminUsername: 'boss', envManagedAdmin: true })
  desk = await person('staff', 'Desk Staff', 'desk@hard.test', { adminUsername: 'desk', adminPermissions: ['bookings.manage', 'users.manage'] })
  await M.Mother.create({ user: mother.id, coach: expert.id, consents: { terms: true, privacy: true, shareMedical: true }, credits: 10, plan: 'village' })
  await M.Mother.create({ user: second.id, coach: expert.id, consents: { terms: true, privacy: true }, credits: 10, plan: 'village' })
  await M.Expert.create({
    ...completeFields(expert.id, { serviceTypes: ['nutrition'] }), accepting: true, verification: { status: 'approved', documents: [] },
    googleCipher: encrypt({ calendarId: 'test', accessToken: 'test', expiresAt: Date.now() + 30 * DAY }),
  })
  await M.Availability.create({ expert: expert.id, weekly: Array.from({ length: 7 }, (_, dow) => ({ dow, start: '08:00', end: '20:00' })), minNoticeH: 0, maxPerDay: 20 })
  service = await M.Service.create({ expert: expert.id, type: 'nutrition', title: 'Nutrition session', durationMin: 45, priceInr: 1200 })
  global.fetch = async (input, options) => String(input).includes('/freeBusy') ? Response.json({ calendars: { primary: { busy: [] } } })
    : String(input).includes('googleapis.com') ? new Response('{}', { status: 500 }) : originalFetch(input, options)
}, { timeout: 180000 })
after(async () => { global.fetch = originalFetch; await mongoose.disconnect(); await db?.stop() })

// ---------------------------------------------------------------- Second sign-in step
let bossSecret, bossRecovery

test('MFA: a password alone does not open an administrator account', async () => {
  const first = ok(await adminPassword('boss'))
  assert.equal(first.mfaRequired, true); assert.equal(first.mfaMode, 'enroll'); assert.equal(first.token, undefined)
  assert.equal((await anon('post', '/auth/mfa/verify').send({ challenge: first.challenge, code: '123456' })).status, 409)
  // The challenge is not a sign-in token.
  assert.equal((await anon('get', '/admin/stats').set(bearer(first.challenge))).status, 401)
  // A token that never passed the second step is refused, even if it is otherwise valid.
  assert.equal((await anon('get', '/admin/stats').set(bearer(tokenFor(boss, { mfa: false })))).status, 401)
  const setup = ok(await anon('post', '/auth/mfa/enroll/start').send({ challenge: first.challenge }))
  assert.match(setup.secret, /^[A-Z2-7]{32}$/); assert.match(setup.otpauthUrl, /^otpauth:\/\/totp\//)
  assert.equal((await anon('post', '/auth/mfa/enroll/confirm').send({ challenge: first.challenge, code: '000000' })).status, 401)
  const done = await anon('post', '/auth/mfa/enroll/confirm').send({ challenge: first.challenge, code: totpAt(setup.secret, currentStep()) })
  const body = ok(done)
  assert.equal(body.recoveryCodes.length, 10); assert.ok(body.token)
  ok(await anon('get', '/admin/stats').set(bearer(body.token)))
  bossSecret = setup.secret; bossRecovery = body.recoveryCodes
  const stored = await User.findById(boss.id).select('+mfaSecret +mfaRecovery +mfaPending')
  assert.notEqual(stored.mfaSecret, bossSecret, 'the secret is stored encrypted')
  assert.ok(!stored.mfaRecovery.includes(bossRecovery[0]), 'recovery codes are stored as hashes')
  assert.ok(!stored.mfaPending)
})

test('MFA: a code works once, a recovery code works once, and no API returns the secret', async () => {
  const challenge = ok(await adminPassword('boss')).challenge
  const code = await freshCode(boss.id, bossSecret)
  const tries = await Promise.all([1, 2, 3, 4].map(() => anon('post', '/auth/mfa/verify').send({ challenge, code })))
  assert.equal(tries.filter(r => r.status === 200).length, 1, 'the same code used at once opens one session')
  await M.Refresh.deleteMany({}); await mongoose.model('LoginThrottle').deleteMany({})

  const used = bossRecovery[0]
  const recovery = await Promise.all([1, 2, 3].map(() => anon('post', '/auth/mfa/verify').send({ challenge, recoveryCode: used.toLowerCase() })))
  assert.equal(recovery.filter(r => r.status === 200).length, 1)
  await mongoose.model('LoginThrottle').deleteMany({})
  assert.equal((await anon('post', '/auth/mfa/verify').send({ challenge, recoveryCode: used })).status, 401)
  assert.equal((await User.findById(boss.id).select('+mfaRecovery')).mfaRecovery.length, 9)
  await mongoose.model('LoginThrottle').deleteMany({})

  for (const path of ['/auth/me', '/admin/users', '/admin/care/users', '/admin/staff']) {
    const text = JSON.stringify(ok(await as(boss, 'get', path)))
    assert.ok(!/mfaSecret|mfaRecovery|mfaPending|passwordHash/.test(text), path)
  }
  assert.ok(await AuditLog.exists({ action: 'auth.mfa_recovery_used' }))
})

test('MFA: repeated wrong codes lock the step', async () => {
  const challenge = ok(await adminPassword('boss')).challenge
  const from = '10.9.9.9', statuses = []
  for (let i = 0; i < 7; i++) statuses.push((await anon('post', '/auth/mfa/verify', from).send({ challenge, code: '111111' })).status)
  assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429, 429])
  await mongoose.model('LoginThrottle').deleteMany({})
})

test('MFA: it cannot be turned off while required, and replacing it needs the old code', async () => {
  assert.equal((await as(boss, 'post', '/auth/mfa/disable').send({ code: await freshCode(boss.id, bossSecret) })).status, 403)
  assert.equal((await as(boss, 'post', '/auth/mfa/setup').send({ code: '000000' })).status, 400)
  const next = ok(await as(boss, 'post', '/auth/mfa/setup').send({ code: await freshCode(boss.id, bossSecret) }))
  assert.notEqual(next.secret, bossSecret)
  const status = ok(await as(boss, 'get', '/auth/mfa/status'))
  assert.equal(status.enabled, true); assert.equal(status.required, true)
  const own = ok(await as(mother, 'get', '/auth/mfa/status'))
  assert.equal(own.enabled, false); assert.equal(own.required, false, 'never forced on a mother')
})

test('MFA: staff must enrol too, and a superadmin can reset a lost authenticator', async () => {
  const { body } = await enrol('desk')
  ok(await anon('get', '/admin/care/users').set(bearer(body.token)))
  assert.equal((await anon('post', `/admin/staff/${desk.id}/reset-mfa`).set(bearer(body.token)).send({ reason: 'lost phone' })).status, 403)
  ok(await as(boss, 'post', `/admin/staff/${desk.id}/reset-mfa`).send({ reason: 'lost phone' }))
  assert.equal((await anon('get', '/admin/care/users').set(bearer(body.token))).status, 401, 'old sessions end')
  assert.equal(ok(await adminPassword('desk')).mfaMode, 'enroll')
  desk = await User.findById(desk.id)
})

test('Two-step sign-in is optional for experts and mothers, and asked for on every way in once on', async () => {
  const signIn = (user, password = PASSWORD) => anon('post', '/auth/login').send({ email: user.email, password })
  for (const role of ['mother', 'expert']) {
    const user = await person(role, `Optional ${role}`, `optional-${role}@hard.test`)
    const before = await signIn(user)
    const plain = ok(before)
    assert.ok(plain.token, 'nothing changes until the person turns it on')
    assert.equal((await as(user, 'post', '/auth/mfa/setup').send({ password: 'not-the-password' })).status, 400)
    const setup = ok(await as(user, 'post', '/auth/mfa/setup').send({ password: PASSWORD }))
    const done = ok(await as(user, 'post', '/auth/mfa/setup/confirm').send({ code: totpAt(setup.secret, currentStep()) }))
    assert.equal(done.recoveryCodes.length, 10); assert.ok(done.token)
    const oldSession = await refresh(cookieOf(before, `garbhika_refresh_${role}`), role)
    assert.equal(oldSession.status, 401, 'sessions without the second step end')
    const asked = ok(await signIn(user))
    assert.equal(asked.mfaRequired, true); assert.equal(asked.mfaMode, 'verify'); assert.equal(asked.token, undefined)
    assert.equal((await anon('get', '/auth/me').set(bearer(asked.challenge))).status, 401)
    assert.equal((await anon('get', '/auth/me').set(bearer(tokenFor(user, { mfa: false })))).status, 401)
    assert.equal((await anon('post', '/auth/mfa/enroll/start').send({ challenge: asked.challenge })).status, 409, 'a password alone cannot replace the app')
    const inside = ok(await anon('post', '/auth/mfa/verify').send({ challenge: asked.challenge, code: await freshCode(user.id, setup.secret) }))
    ok(await anon('get', '/auth/me').set(bearer(inside.token)))
    assert.equal((await anon('get', '/admin/stats').set(bearer(inside.token))).status, 403, 'it gives no extra rights')
    // Turning it off needs a code, or a recovery code, and ends the sessions.
    assert.equal((await as(user, 'post', '/auth/mfa/disable').send({ code: '000000' })).status, 400)
    ok(await as(user, 'post', '/auth/mfa/disable').send({ recoveryCode: done.recoveryCodes[0] }))
    assert.ok(ok(await signIn(user)).token)
  }
})

test('Two-step sign-in: the owner can reset it for someone who lost their phone', async () => {
  const user = await person('mother', 'Lost Phone', 'lost@hard.test')
  const setup = ok(await as(user, 'post', '/auth/mfa/setup').send({ password: PASSWORD }))
  ok(await as(user, 'post', '/auth/mfa/setup/confirm').send({ code: totpAt(setup.secret, currentStep()) }))
  const reset = who => as(who, 'post', `/admin/users/${user.id}/reset-mfa`).send({ reason: 'lost phone' })
  assert.equal(ok(await as(boss, 'get', `/admin/care/users/${user.id}`)).account.twoStep, true)
  for (const who of [mother, expert, desk]) assert.equal((await reset(who)).status, 403, who.role)
  assert.equal((await as(boss, 'post', `/admin/users/${boss.id}/reset-mfa`).send({ reason: 'lost phone' })).status, 404, 'not for administrators')
  ok(await reset(boss))
  assert.ok(ok(await anon('post', '/auth/login').send({ email: user.email, password: PASSWORD })).token)
  assert.equal((await reset(boss)).status, 404)
  assert.ok(await AuditLog.exists({ action: 'user.mfa_reset', resourceId: user.id }))
})

test('Sign-up does not reveal whether an address is registered', async () => {
  const sent = [], previous = global.fetch
  global.fetch = async (url, options) => String(url).includes('brevo') ? (sent.push(JSON.parse(options.body)), { ok: true }) : previous(url, options)
  process.env.BREVO_API_KEY = 'test'; process.env.BREVO_SENDER_EMAIL = 'sender@example.test'
  try {
    await mongoose.connection.collection('ratecounters').deleteMany({})
    const form = email => ({ name: 'Fresh Person', email, password: PASSWORD, confirmPassword: PASSWORD, acceptTerms: true })
    const fresh = await anon('post', '/auth/register').send(form('brand-new@hard.test'))
    const taken = await anon('post', '/auth/register').send(form(mother.email))
    assert.equal(taken.status, fresh.status)
    assert.deepEqual(Object.keys(taken.body).sort(), Object.keys(fresh.body).sort())
    assert.deepEqual(Object.keys(jwt.decode(taken.body.challenge)).sort(), Object.keys(jwt.decode(fresh.body.challenge)).sort())
    assert.match(sent.at(-1).subject, /already have/); assert.ok(!/code is/.test(sent.at(-1).textContent))
    for (const path of ['/auth/verification/resend', '/auth/verification/confirm']) {
      const [a, b] = await Promise.all([fresh, taken].map(r => anon('post', path).send({ challenge: r.body.challenge, code: '000000' })))
      assert.equal(a.status, b.status, path); assert.equal(a.body.message, b.body.message, path)
    }
    for (let i = 0; i < 5; i++) await anon('post', '/auth/verification/confirm').send({ challenge: taken.body.challenge, code: '000000' })
    for (let i = 0; i < 5; i++) await anon('post', '/auth/verification/confirm').send({ challenge: fresh.body.challenge, code: '000000' })
    const [a, b] = await Promise.all([fresh, taken].map(r => anon('post', '/auth/verification/confirm').send({ challenge: r.body.challenge, code: '000000' })))
    assert.equal(a.body.message, b.body.message); assert.match(a.body.message, /attempt limit/)
    const before = sent.length
    for (let i = 0; i < 5; i++) assert.equal((await anon('post', '/auth/register').send(form(mother.email))).status, 201)
    assert.equal(sent.length - before, 2, 'the owner gets at most three notices an hour')
    ok(await anon('post', '/auth/login').send({ email: mother.email, password: PASSWORD }))
    assert.equal(await User.countDocuments({ email: mother.email }), 1)
  } finally {
    global.fetch = previous; delete process.env.BREVO_API_KEY; delete process.env.BREVO_SENDER_EMAIL
  }
})

// ---------------------------------------------------------------- Sessions and tokens
test('Sessions: renewal rotates the token and a replayed token ends the whole session', async () => {
  await M.Refresh.deleteMany({})
  const login = await anon('post', '/auth/login').send({ email: 'asha@hard.test', password: PASSWORD })
  ok(login)
  const first = cookieOf(login, 'garbhika_refresh_mother')
  const renewed = await refresh(first, 'mother'); ok(renewed)
  const next = cookieOf(renewed, 'garbhika_refresh_mother')
  assert.notEqual(next, first)
  assert.equal((await refresh(first, 'mother')).status, 401, 'an exchanged token is not accepted again')
  const stillFine = await refresh(next, 'mother'); ok(stillFine)
  const latest = cookieOf(stillFine, 'garbhika_refresh_mother')
  // Later than the short two-tab allowance, the same replay is treated as theft.
  await M.Refresh.updateMany({ rotatedAt: { $ne: null } }, { $set: { rotatedAt: new Date(Date.now() - 120000) } })
  assert.equal((await refresh(first, 'mother')).status, 401)
  assert.equal((await refresh(latest, 'mother')).status, 401, 'the newest token of that session is revoked too')
  assert.ok(await SecurityEvent.exists({ event: 'session.refresh_reuse' }))
})

test('Sessions: many renewals of one token at once succeed only once', async () => {
  await M.Refresh.deleteMany({})
  const login = await anon('post', '/auth/login').send({ email: 'asha@hard.test', password: PASSWORD })
  const cookie = cookieOf(login, 'garbhika_refresh_mother')
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => refresh(cookie, 'mother')))
  assert.equal(results.filter(r => r.status === 200).length, 1)
})

test('Sessions: administrators have a short idle limit and a fixed maximum length', async () => {
  await M.Refresh.deleteMany({})
  const challenge = ok(await adminPassword('boss')).challenge
  const res = await anon('post', '/auth/mfa/verify').send({ challenge, code: await freshCode(boss.id, bossSecret) })
  ok(res)
  const header = res.headers['set-cookie'].join()
  assert.match(header, /HttpOnly/); assert.match(header, /SameSite=Lax/); assert.match(header, /Max-Age=3600/)
  const renewed = await refresh(cookieOf(res, 'garbhika_refresh_admin')); ok(renewed)
  await M.Refresh.updateMany({}, { $set: { startedAt: new Date(Date.now() - 13 * 3600000) } })
  assert.equal((await refresh(cookieOf(renewed, 'garbhika_refresh_admin'))).status, 401)
})

test('Sessions: an administrator session from before the second step was required cannot be renewed', async () => {
  const raw = 'ab'.repeat(40)
  const { createHash } = await import('node:crypto')
  await M.Refresh.create({ hash: createHash('sha256').update(raw).digest('hex'), user: boss.id, version: (await User.findById(boss.id)).tokenVersion, portal: 'admin', expiresAt: new Date(Date.now() + DAY) })
  assert.equal((await refresh('garbhika_refresh_admin=' + raw)).status, 401)
})

test('Tokens: unsigned, wrongly addressed and expired tokens are refused; a previous key works during rotation', async () => {
  const claims = { sub: mother.id, purpose: 'access', version: 0 }
  const attempts = {
    unsigned: jwt.sign({ ...claims }, null, { algorithm: 'none', ...ACCESS_CLAIMS }),
    otherAudience: jwt.sign(claims, process.env.JWT_SECRET, { issuer: ACCESS_CLAIMS.issuer, audience: 'someone-else' }),
    noIssuer: jwt.sign(claims, process.env.JWT_SECRET),
    expired: jwt.sign({ ...claims, exp: Math.floor(Date.now() / 1000) - 10 }, process.env.JWT_SECRET, ACCESS_CLAIMS),
    wrongKey: jwt.sign(claims, 'x'.repeat(40), ACCESS_CLAIMS),
    otherPurpose: jwt.sign({ ...claims, purpose: 'verify-email' }, process.env.JWT_SECRET, ACCESS_CLAIMS),
  }
  for (const [name, token] of Object.entries(attempts)) assert.equal((await anon('get', '/auth/me').set(bearer(token))).status, 401, name)
  process.env.JWT_SECRET_PREVIOUS = 'x'.repeat(40)
  ok(await anon('get', '/auth/me').set(bearer(attempts.wrongKey)))
  delete process.env.JWT_SECRET_PREVIOUS
})

// ---------------------------------------------------------------- Step-up and approval limits
const paidBooking = async amount => {
  const startAt = new Date(Date.now() + 3 * DAY)
  return Booking.create({
    name: mother.name, email: mother.email, preferredDate: startAt, dateKey: day(3), timeSlot: 'paid-' + new mongoose.Types.ObjectId(), expertKey: expert.id,
    user: mother.id, mother: mother.id, expert: expert.id, service: service.id, status: 'confirmed', mode: 'instant', startAt, endAt: new Date(+startAt + 2700000),
    payment: { kind: 'paid', amount, captured: true, status: 'captured', orderId: 'mock_o_' + new mongoose.Types.ObjectId(), paymentId: 'mock_pay_' + new mongoose.Types.ObjectId() },
  })
}

test('Step-up: sensitive actions need a recent confirmation', async () => {
  const stale = { at: Date.now() - 60 * 60000 }
  const body = { name: 'New Staff', email: 'new@hard.test', username: 'newstaff', password: 'Harbour-Kettle-93', permissions: ['bookings.read'] }
  const refused = await as(boss, 'post', '/admin/staff', stale).send(body)
  assert.equal(refused.status, 403); assert.equal(refused.body.code, 'reauth_required'); assert.equal(refused.body.method, 'code')
  const b = await paidBooking(1200)
  for (const [method, path, send] of [
    ['post', `/admin/bookings/${b.id}/refund`, { fraction: 1, reason: 'test' }],
    ['post', `/admin/bookings/${b.id}/cancel`, { reason: 'test reason' }],
    ['patch', `/admin/users/${second.id}/status`, { status: 'suspended', reason: 'test reason' }],
    ['patch', `/admin/staff/${desk.id}`, { status: 'suspended', reason: 'test reason' }],
    ['put', '/admin/care/settings', { key: 'supportEmail', value: 'a@b.co' }],
    ['post', `/admin/payouts/${b.id}/mark-paid`, { utr: 'UTR12345' }],
    ['post', `/admin/refund-requests/${b.id}/decision`, { status: 'denied', reason: 'test reason' }],
  ]) assert.equal((await as(boss, method, path, stale).send(send)).body.code, 'reauth_required', path)

  const session = tokenFor(boss, stale)
  assert.equal((await anon('post', '/auth/reauth').set(bearer(session)).send({ code: '000000' })).status, 400)
  const { token } = ok(await anon('post', '/auth/reauth').set(bearer(session)).send({ code: await freshCode(boss.id, bossSecret) }))
  ok(await anon('post', '/admin/staff').set(bearer(token)).send(body), 201)
  await mongoose.model('LoginThrottle').deleteMany({})
})

test('Approval limit: staff cannot get round the ₹5,000 refund limit by cancelling the session', async () => {
  const b = await paidBooking(6000)
  const res = await as(desk, 'post', `/admin/bookings/${b.id}/cancel`).send({ reason: 'customer asked' })
  assert.equal(res.status, 403, JSON.stringify(res.body))
  assert.equal((await Booking.findById(b.id)).status, 'confirmed')
  ok(await as(desk, 'post', `/admin/bookings/${(await paidBooking(1200)).id}/cancel`).send({ reason: 'customer asked' }))
  ok(await as(boss, 'post', `/admin/bookings/${b.id}/cancel`).send({ reason: 'approved by owner' }))
})

// ---------------------------------------------------------------- Passwords and sign-in
test('Passwords: common and personal passwords are refused everywhere one is set', async () => {
  for (const weak of ['password123', 'qwertyuiop', 'aaaaaaaaaaaa', 'garbhika2026']) assert.equal(isCommonPassword(weak), true, weak)
  assert.equal(isCommonPassword('asha.verma99', ['asha.verma@hard.test']), true)
  assert.equal(isCommonPassword('Meadow-Lantern-42'), false)
  const signup = password => anon('post', '/auth/register').send({ name: 'Nita Rao', email: 'nita@hard.test', password, confirmPassword: password, acceptTerms: true })
  assert.equal((await signup('password123')).status, 400)
  assert.equal((await as(mother, 'post', '/me/password').send({ currentPassword: PASSWORD, newPassword: 'iloveyou' })).status, 400)
  assert.equal((await as(boss, 'post', '/admin/staff').send({ name: 'Weak Staff', email: 'weak@hard.test', username: 'weakstaff', password: 'Short-pw-1', permissions: [] })).status, 400, 'staff need 12 characters')
})

test('Passwords: the breach check sends only a hash prefix and survives an outage', async () => {
  const seen = []
  const previous = global.fetch
  const { createHash } = await import('node:crypto')
  const digest = createHash('sha1').update('Meadow-Lantern-42').digest('hex').toUpperCase()
  process.env.PASSWORD_BREACH_CHECK = 'on'
  global.fetch = async url => { seen.push(String(url)); return new Response(`${digest.slice(5)}:12\r\nFFFF:1`) }
  assert.equal(await isBreachedPassword('Meadow-Lantern-42'), true)
  assert.equal(await isBreachedPassword('Another-Phrase-77'), false)
  assert.ok(seen.every(url => url.split('/').pop().length === 5))
  global.fetch = async () => { throw new Error('offline') }
  assert.equal(await isBreachedPassword('Meadow-Lantern-42'), false)
  global.fetch = previous; delete process.env.PASSWORD_BREACH_CHECK
})

test('Sign-in: unknown and known accounts answer alike, and attempts are logged without passwords', async () => {
  const unknown = await anon('post', '/auth/login').send({ email: 'nobody@hard.test', password: 'Wrong-Guess-99' })
  const known = await anon('post', '/auth/login').send({ email: 'second@hard.test', password: 'Wrong-Guess-99' })
  assert.equal(unknown.status, 401); assert.equal(known.status, 401); assert.equal(unknown.body.message, known.body.message)
  await wait(200)
  const events = await SecurityEvent.find({ event: 'auth.login', result: 'failure' }).lean()
  assert.ok(events.length >= 2)
  assert.ok(!JSON.stringify(await SecurityEvent.find().lean()).match(/Wrong-Guess-99|Meadow-Lantern-42/))
  assert.equal((await as(desk, 'get', '/admin/security-events')).status, 403, 'staff cannot read security events')
  assert.equal((await as(mother, 'get', '/admin/security-events')).status, 403)
  assert.ok(ok(await as(boss, 'get', '/admin/security-events')).items.length)
  await mongoose.model('LoginThrottle').deleteMany({})
})

// ---------------------------------------------------------------- Input, headers and limits
test('Input: database operators, prototype keys and non-JSON bodies are refused', async () => {
  for (const body of ['{"email":{"$ne":null},"password":"x"}', '{"__proto__":{"role":"superadmin"}}', '{"profile":{"constructor":{"prototype":{}}}}'])
    assert.equal((await anon('post', '/auth/login').set('Content-Type', 'application/json').send(body)).status, 400, body)
  assert.equal((await anon('post', '/auth/login').type('form').send('email=a@b.co&password=x')).status, 415)
  assert.equal((await anon('post', '/inquiries').set('Content-Type', 'text/plain').send('hello')).status, 415)
})

test('Input: NUL characters in searches and bodies are refused instead of crashing the database query', async () => {
  for (const path of ['/content/blog?q=%00x', '/experts?search=a%00'])
    assert.equal((await anon('get', path)).status, 400, path)
  assert.equal((await as(boss, 'get', '/admin/care/users?q=%00')).status, 400)
  assert.equal((await anon('post', '/auth/login').send({ email: 'a\u0000@b.co', password: 'x' })).status, 400)
})

test('Headers: private answers are not cached and odd request ids are replaced', async () => {
  const me = await as(mother, 'get', '/auth/me')
  assert.equal(me.headers['cache-control'], 'no-store')
  assert.match(me.headers['permissions-policy'], /camera=\(\)/)
  assert.ok(me.headers['content-security-policy']); assert.ok(me.headers['strict-transport-security'])
  assert.equal(me.headers['x-content-type-options'], 'nosniff')
  const odd = await anon('get', '/health').set('X-Request-Id', 'abc def GET /forged')
  assert.notEqual(odd.headers['x-request-id'], 'abc def GET /forged')
  assert.equal((await anon('get', '/health').set('X-Request-Id', 'trace-1')).headers['x-request-id'], 'trace-1')
  const foreign = await anon('get', '/health').set('Origin', 'https://evil.example')
  assert.equal(foreign.headers['access-control-allow-origin'], undefined)
  process.env.NODE_ENV = 'production'
  const ready = await anon('get', '/health/ready')
  process.env.NODE_ENV = 'development'
  assert.equal(ready.body.checks.integrations, undefined)
})

test('Limits: data export is limited per account', async () => {
  const statuses = []
  for (let i = 0; i < 12; i++) statuses.push((await as(second, 'get', '/me/export')).status)
  assert.deepEqual(statuses.slice(0, 10), Array(10).fill(200))
  assert.deepEqual(statuses.slice(10), [429, 429])
  assert.ok(await SecurityEvent.exists({ event: 'data.export' }))
})

// ---------------------------------------------------------------- Third parties
test('Calendar connection: only the signed-in expert who started it can finish it', async () => {
  Object.assign(process.env, { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret', GOOGLE_REDIRECT_URI: 'http://localhost/api/expert/google/callback' })
  const start = await as(expert, 'get', '/expert/google/connect'); ok(start)
  const state = new URL(start.body.url).searchParams.get('state')
  let exchanged = 0
  const previous = global.fetch
  global.fetch = async (input, options) => { if (String(input).includes('oauth2.googleapis.com/token')) { exchanged++; return new Response('{}', { status: 400 }) } return previous(input, options) }
  // The public callback only hands the code back to the website; it links nothing.
  const back = await request(app).get('/api/expert/google/callback').query({ state, code: 'victim-code' })
  assert.match(back.headers.location, /calendar=finish#code=victim-code&state=/); assert.equal(exchanged, 0)
  // Someone else who was sent the link cannot attach their calendar to the sender's account.
  const victim = await person('expert', 'Victim Expert', 'victim@hard.test')
  const stolen = await as(victim, 'post', '/expert/google/complete').send({ code: 'victim-code', state })
  assert.equal(stolen.status, 403); assert.equal(stolen.body.reason, 'expired'); assert.equal(exchanged, 0)
  assert.equal((await anon('post', '/expert/google/complete').send({ code: 'victim-code', state })).status, 401)
  await as(expert, 'post', '/expert/google/complete').send({ code: 'own-code', state })
  assert.equal(exchanged, 1)
  global.fetch = previous
  delete process.env.GOOGLE_CLIENT_ID
})

test('Webhooks: unsigned events are refused and recorded', async () => {
  assert.equal((await anon('post', '/webhooks/razorpay').set('Content-Type', 'application/json').send('{"event":"payment.captured"}')).status, 401)
  assert.equal((await anon('post', '/webhooks/video').set('Content-Type', 'application/json').send('{}')).status, 401)
  await wait(200)
  assert.equal(await SecurityEvent.countDocuments({ event: 'webhook.rejected' }), 2)
})

test('Uploads: with a virus scanner configured, infected files and unscanned files are not stored', async () => {
  const scanner = createServer(socket => {
    const chunks = []
    socket.on('data', data => {
      chunks.push(data)
      const all = Buffer.concat(chunks)
      if (all.subarray(-4).equals(Buffer.alloc(4))) socket.end(all.includes('EICAR-TEST') ? 'stream: Eicar-Signature FOUND\0' : 'stream: OK\0')
    })
  })
  await new Promise(resolve => scanner.listen(0, resolve))
  Object.assign(process.env, { CLAMAV_HOST: '127.0.0.1', CLAMAV_PORT: String(scanner.address().port) })
  const upload = content => as(expert, 'post', '/expert/profile/verification-image')
    .send({ name: 'licence.pdf', mime: 'application/pdf', base64: Buffer.from('%PDF-1.4\n' + content).toString('base64') })
  const before = await M.Document.countDocuments()
  assert.equal((await upload('EICAR-TEST')).status, 422)
  assert.equal(await M.Document.countDocuments(), before)
  ok(await upload('a clean page'), 201)
  await new Promise(resolve => scanner.close(resolve))
  assert.equal((await upload('a clean page')).status, 503, 'fails closed when the scanner is down')
  assert.equal(await M.Document.countDocuments(), before + 1)
  delete process.env.CLAMAV_HOST; delete process.env.CLAMAV_PORT
})

// ---------------------------------------------------------------- Live connections
test('Live connections: foreign origins and revoked or flooding clients are cut off', async () => {
  const server = app.listen(0)
  const realtime = await attachRealtime(server, { revalidateMs: 150 })
  const url = `http://127.0.0.1:${server.address().port}`
  const open = (token, origin = ORIGIN) => new Promise(resolve => {
    const socket = connectSocket(url, { auth: { token }, transports: ['websocket'], extraHeaders: { origin }, reconnection: false })
    socket.on('connect', () => resolve({ socket, connected: true }))
    socket.on('connect_error', () => resolve({ socket, connected: false }))
  })
  const closed = socket => new Promise(resolve => { socket.on('disconnect', () => resolve(true)); setTimeout(() => resolve(false), 3000) })

  assert.equal((await open('nonsense')).connected, false)
  assert.equal((await open(tokenFor(mother), 'https://evil.example')).connected, false)
  assert.equal((await open(tokenFor(boss, { mfa: false }))).connected, false)

  const flood = await open(tokenFor(mother)); assert.equal(flood.connected, true)
  const cut = closed(flood.socket)
  for (let i = 0; i < 60; i++) flood.socket.emit('typing', { thread: 'x', active: true })
  assert.equal(await cut, true, 'flooding client is disconnected')

  const signedOut = await open(tokenFor(mother)); const gone = closed(signedOut.socket)
  disconnectUser(mother.id)
  assert.equal(await gone, true)

  const quiet = await open(tokenFor(second)); let received = 0
  quiet.socket.on('notification:new', () => received++)
  const dropped = closed(quiet.socket)
  await User.updateOne({ _id: second.id }, { $set: { status: 'suspended' } })
  assert.equal(await dropped, true, 'a suspended account is dropped even if it sends nothing')
  emitUser(second.id, 'notification:new', { id: 'x' })
  await wait(100)
  assert.equal(received, 0)
  await User.updateOne({ _id: second.id }, { $set: { status: 'active' } })
  await new Promise(resolve => realtime.close(resolve))
})

test('Push subscriptions: only the two keys are stored and an account keeps ten devices', async () => {
  for (let i = 0; i < 12; i++)
    ok(await as(second, 'post', '/me/push-subscriptions').send({ endpoint: `https://fcm.googleapis.com/fcm/send/device-${i}`, keys: { p256dh: 'p'.repeat(20), auth: 'a'.repeat(10), extra: 'x'.repeat(50) } }))
  const rows = await mongoose.models.PushSubscription.find({ user: second.id }).lean()
  assert.equal(rows.length, 10)
  assert.deepEqual(Object.keys(rows[0].keys).sort(), ['auth', 'p256dh'])
  assert.equal((await as(second, 'post', '/me/push-subscriptions').send({ endpoint: 'https://internal.example/x', keys: { p256dh: 'p', auth: 'a' } })).status, 400)
})

test('Roles: an expert account without a profile is refused, not crashed', async () => {
  const bare = await person('expert', 'Bare Expert', 'bare@hard.test')
  assert.equal((await as(bare, 'post', '/expert/services').send({})).status, 403)
})

test('Sign-in: the password reset reply does not wait for the email to be sent', async () => {
  const previous = global.fetch
  Object.assign(process.env, { BREVO_API_KEY: 'test-key', BREVO_SENDER_EMAIL: 'no-reply@hard.test' })
  global.fetch = async (input, options) => { if (String(input).includes('brevo')) { await wait(1500); return new Response('{}', { status: 201 }) } return previous(input, options) }
  try {
    const started = Date.now()
    ok(await anon('post', '/auth/forgot-password').send({ email: 'second@hard.test' }))
    assert.ok(Date.now() - started < 1000, `reply took ${Date.now() - started} ms`)
    await wait(1600)
  } finally {
    global.fetch = previous
    delete process.env.BREVO_API_KEY
    delete process.env.BREVO_SENDER_EMAIL
  }
})

test('Limits: every costly account action carries its own quota', async () => {
  const id = '000000000000000000000000'
  const routes = [
    [mother, 'post', `/bookings/${id}/refund-request`, 20], [mother, 'post', '/community/posts', 20],
    [mother, 'post', `/community/posts/${id}/report`, 30], [mother, 'post', '/me/push-subscriptions', 30],
    [mother, 'get', '/me/export', 10], [mother, 'post', `/threads/${id}/messages`, 40],
    [mother, 'post', `/messages/${id}/report`, 30], [mother, 'post', `/reviews/${id}/report`, 30],
  ]
  for (const [user, method, path, quota] of routes) {
    const res = await as(user, method, path).send(method === 'get' ? undefined : {})
    assert.match(String(res.headers['ratelimit-policy']), new RegExp(`q=${quota};`), `${path}: ${res.status} ${res.headers['ratelimit-policy']}`)
  }
})

test('Privacy: after the waiting period a deleted account keeps no personal or health data', async () => {
  const leaving = await person('mother', 'Leaving Person', 'leaving@hard.test', { profile: { completed: true, context: 'private context', dueDate: day(90) } })
  const profile = await M.Mother.create({ user: leaving.id, consents: { terms: true, privacy: true }, deletionAt: new Date(Date.now() - 1000) })
  await M.Journal.create({ mother: leaving.id, date: day(0), noteCipher: encrypt('a private journal note') })
  await M.Refresh.create({ user: leaving.id, hash: 'x'.repeat(64), expiresAt: new Date(Date.now() + DAY) })
  const stale = tokenFor(leaving)
  await tickJobs()
  const after = await User.findById(leaving.id).lean()
  assert.deepEqual([after.name, after.status, after.email.startsWith('deleted-')], ['Deleted account', 'deleted', true])
  assert.equal(after.profile?.context || '', '')
  assert.equal(await M.Mother.countDocuments({ _id: profile.id }), 0)
  assert.equal(await M.Journal.countDocuments({ mother: leaving.id }), 0)
  assert.equal(await M.Refresh.countDocuments({ user: leaving.id }), 0)
  assert.equal((await anon('get', '/auth/me').set(bearer(stale))).status, 401)
})

// ---------------------------------------------------------------- Deny by default
const mounts = [
  ['/api/auth', [authRoutes, mfaRoutes]],
  ['/api', [expertPhotoRoutes, articleRoutes, documentRoutes, groupRoutes, receiptRoutes, channelRoutes, googleRoutes, onboardingRoutes, featureV2Routes, enhancementRoutes, careRoutes, publicRoutes, contentRoutes]],
  ['/api/me', [customerRoutes]],
  ['/api/admin', [adminRoutes]],
]
export const allRoutes = () => mounts.flatMap(([prefix, routers]) => routers.flatMap(router => router.stack.filter(layer => layer.route)
  .flatMap(layer => Object.keys(layer.route.methods).map(method => ({ method, path: (prefix + layer.route.path).replace(/\/$/, '') })))))
const concrete = path => path.replace(/:resource/, 'users').replace(/:(\w*[iI]d)\b/g, () => String(new mongoose.Types.ObjectId())).replace(/:\w+/g, 'sample')

// Everything a visitor may reach without signing in. A new route must be added here on purpose.
const PUBLIC = new Set([
  'get /api/auth/google/config', 'post /api/auth/google', 'post /api/auth/register', 'post /api/auth/login', 'post /api/auth/admin/login',
  'post /api/auth/verification/resend', 'post /api/auth/verification/confirm', 'post /api/auth/verification/development-bypass',
  'post /api/auth/refresh', 'post /api/auth/logout', 'post /api/auth/forgot-password', 'post /api/auth/reset-password',
  'post /api/auth/mfa/enroll/start', 'post /api/auth/mfa/enroll/confirm', 'post /api/auth/mfa/verify',
  'get /api/content/images/:id', 'get /api/content/:kind', 'get /api/content/:kind/:slug', 'post /api/content/knowledge-base/:slug/feedback',
  'get /api/expert/google/callback', 'post /api/expert/apply', 'get /api/experts', 'get /api/experts/:id/slots', 'get /api/experts/photos/:photoId',
  'get /api/care/config', 'get /api/groups', 'post /api/inquiries', 'get /api/bookings/availability',
  'post /api/newsletter/subscribe', 'get /api/newsletter/unsubscribe', 'post /api/community/join', 'get /api/community',
])

test('Access control: every route except the public list refuses visitors', async () => {
  const exposed = []
  for (const { method, path } of allRoutes()) {
    if (PUBLIC.has(`${method} ${path}`)) continue
    const res = await request(app)[method](concrete(path)).set('X-Forwarded-For', nextIp()).send(method === 'get' ? undefined : {})
    if (![401, 403].includes(res.status)) exposed.push(`${method} ${path} -> ${res.status}`)
  }
  assert.deepEqual(exposed, [])
})

test('Access control: customers, experts and staff without permissions cannot use any admin route', async () => {
  const noRights = await person('staff', 'No Rights', 'none@hard.test', { adminPermissions: [] })
  const routes = allRoutes().filter(r => r.path.startsWith('/api/admin'))
  assert.ok(routes.length > 40, String(routes.length))
  const reached = []
  for (const user of [mother, expert, noRights])
    for (const { method, path } of routes) {
      const res = await as(user, method, concrete(path).slice(4)).send(method === 'get' ? undefined : {})
      if (res.status !== 403) reached.push(`${user.role} ${method} ${path} -> ${res.status}`)
    }
  assert.deepEqual(reached, [])
})

// ---------------------------------------------------------------- Concurrency
test('Concurrency: one slot cannot be booked twice and one credit cannot pay twice', async () => {
  const input = { serviceId: service.id, mode: 'instant', startAt: at(5, '10:00'), paymentKind: 'credit', acceptedTerms: true, reason: 'Nutrition advice' }
  const same = await Promise.allSettled([mother, second, mother, second].map(user => createBooking(user, input)))
  assert.equal(same.filter(r => r.status === 'fulfilled').length, 1)
  await M.Mother.updateOne({ user: mother.id }, { $set: { credits: 1 } })
  const spread = await Promise.allSettled(['11:00', '13:00', '15:00', '17:00'].map(time => createBooking(mother, { ...input, startAt: at(6, time) })))
  assert.equal(spread.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal((await M.Mother.findOne({ user: mother.id })).credits, 0)
})

test('Unpaid bookings: refused on the live site, open to administrators, and can be allowed', async () => {
  const input = { serviceId: service.id, mode: 'instant', startAt: at(7, '10:00'), paymentKind: 'paid', acceptedTerms: true, reason: 'Nutrition advice' }
  const later = time => ({ ...input, startAt: at(7, time) })
  const mode = process.env.NODE_ENV
  try {
    process.env.UNPAID_BOOKINGS = 'block'
    await assert.rejects(createBooking(second, input), /cannot be booked online/)
    delete process.env.UNPAID_BOOKINGS
    assert.equal((await createBooking(second, input)).payment.kind, 'bypass', 'test servers still book without keys')
    process.env.NODE_ENV = 'production'
    await assert.rejects(createBooking(second, later('12:00')), /cannot be booked online/)
    assert.equal((await createBooking(second, later('12:00'), { createdBy: boss.id })).payment.kind, 'bypass', 'an administrator may book for a customer')
    process.env.UNPAID_BOOKINGS = 'allow'
    assert.equal((await createBooking(second, later('14:00'))).payment.kind, 'bypass')
  } finally { process.env.NODE_ENV = mode; delete process.env.UNPAID_BOOKINGS }
})

// ---------------------------------------------------------------- Limits
test('Request limits are stored in the database, so a restart does not reset them', async () => {
  const counters = mongoose.connection.collection('ratecounters')
  await counters.deleteMany({})
  const send = api => request(api).post('/api/inquiries').set('X-Forwarded-For', '10.7.7.7').set('Origin', ORIGIN).send({})
  const statuses = []
  for (let i = 0; i < 5; i++) statuses.push((await send(app)).status)
  assert.ok(!statuses.includes(429), statuses.join())
  assert.equal((await send(createApp())).status, 429, 'a new process sees the same count')
  assert.ok(!(await counters.find().toArray()).some(row => JSON.stringify(row).includes('10.7.7.7')), 'addresses are not stored as they are')
  await counters.deleteMany({})
})

test('Lockout: strangers guessing a password cannot lock the owner out of a browser they use', async () => {
  const throttle = mongoose.model('LoginThrottle')
  await throttle.deleteMany({}); await mongoose.connection.collection('ratecounters').deleteMany({})
  const owner = await person('mother', 'Lock Owner', 'owner@hard.test')
  const signIn = (password, cookie) => { const req = anon('post', '/auth/login'); if (cookie) req.set('Cookie', cookie); return req.send({ email: owner.email, password }) }
  const first = await signIn(PASSWORD)
  ok(first)
  const known = (first.headers['set-cookie'] || []).find(c => c.startsWith('garbhika_known_'))
  assert.match(known, /Path=\/api\/auth; HttpOnly; SameSite=Lax; Max-Age=7776000$/)
  const device = known.split(';')[0]
  for (let i = 0; i < 25; i++) await signIn('wrong-password-' + i)
  assert.equal((await signIn(PASSWORD)).status, 429, 'an unknown browser is locked out with the guesser')
  assert.equal((await signIn(PASSWORD, device.slice(0, -1) + (device.endsWith('0') ? '1' : '0'))).status, 429, 'a forged cookie does not help')
  ok(await signIn(PASSWORD, device))
  assert.equal((await signIn(PASSWORD)).status, 429, 'the owner signing in does not give the guesser new tries')
  const guesses = []
  for (let i = 0; i < 6; i++) guesses.push((await signIn('stolen-cookie-guess-' + i, device)).status)
  assert.deepEqual(guesses, [401, 401, 401, 401, 401, 429], 'a copied cookie still gets only five tries')
  await throttle.deleteMany({})
})

// ---------------------------------------------------------------- Keys and settings
test('Key rotation: stored health data is moved to the new key without loss', async () => {
  const oldKey = process.env.HEALTH_DATA_KEY, newKey = '22'.repeat(32)
  await M.Journal.create({ mother: mother.id, date: day(0), noteCipher: encrypt('a private note') })
  const file = await M.Document.create({ owner: mother.id, name: 'scan.pdf', mime: 'application/pdf', size: 4, cipher: encryptBuffer(Buffer.from('scan')) })
  Object.assign(process.env, { HEALTH_DATA_KEY: newKey, HEALTH_DATA_KEY_PREVIOUS: oldKey })
  const dry = await rotateHealthKey()
  assert.ok(dry.outdated >= 3); assert.equal(dry.rewritten, 0)
  const done = await rotateHealthKey({ apply: true })
  assert.equal(done.rewritten, dry.outdated); assert.equal(done.unreadable, 0)
  delete process.env.HEALTH_DATA_KEY_PREVIOUS
  assert.equal((await rotateHealthKeyCheck()).outdated, 0)
  assert.equal(decrypt((await M.Journal.findOne({ mother: mother.id }).select('+noteCipher')).noteCipher), 'a private note')
  assert.equal(decryptBuffer((await M.Document.findById(file.id).select('+cipher')).cipher).toString(), 'scan')
  const secret = decrypt((await User.findById(boss.id).select('+mfaSecret')).mfaSecret)
  assert.equal(secret, bossSecret, 'authenticator secrets are rotated too')
  async function rotateHealthKeyCheck() {
    process.env.HEALTH_DATA_KEY_PREVIOUS = oldKey
    const result = await rotateHealthKey()
    delete process.env.HEALTH_DATA_KEY_PREVIOUS
    return result
  }
})

test('Start-up warnings name risky production settings', () => {
  const warnings = configurationWarnings({ NODE_ENV: 'production', MONGODB_URI: 'mongodb://db.example.com:27017/garbhika', JWT_SECRET: 'change-me-change-me-change-me-change-me', ADMIN_PASSWORD: 'Short-pw9' }).join('\n')
  for (const text of ['placeholder', 'without TLS', 'no username', 'UNPAID_BOOKINGS', 'virus scanner', 'shorter than 12']) assert.ok(warnings.includes(text), text)
})
