// The site while the Google app is not published: both Google switches are off (the default),
// and what the administrator's switches in Admin > Settings do.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import jwt from 'jsonwebtoken'
import mongoose from 'mongoose'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import request from 'supertest'
import { completeFields } from '../test/complete-profile.js'
import { createApp } from '../src/app.js'
import Booking from '../src/models/Booking.js'
import User from '../src/models/User.js'
import AuditLog from '../src/models/AuditLog.js'
import { Availability, Expert, Job, Mother, Notification, Service, Settings } from '../src/care/models.js'
import { useGoogleChoices } from '../src/config/features.js'
import { loadCarePolicy } from '../src/care/configuration.js'
import { encrypt } from '../src/care/security.js'
import { deliver } from '../src/care/jobs.js'
import { ACCESS_CLAIMS } from '../src/services/tokens.js'

delete process.env.GOOGLE_ENABLED

const ORIGIN = 'https://garbhika.test'
const DAY = 86400000

test('with Google off: password sign-in, booking and video calls all work without Google', { timeout: 120000 }, async t => {
  Object.assign(process.env, {
    JWT_SECRET: 'garbhika-google-off-integration-test-secret', CLIENT_URL: ORIGIN, PASSWORD_BREACH_CHECK: 'off',
    BREVO_API_KEY: 'test-api-key', BREVO_SENDER_EMAIL: 'sessions@garbhika.test',
    // The Google settings are still on the server; the switch alone must keep Google out.
    GOOGLE_SIGN_IN_CLIENT_ID: 'test.apps.googleusercontent.com', GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret',
    GOOGLE_REDIRECT_URI: ORIGIN + '/api/expert/google/callback',
  })
  delete process.env.DAILY_API_KEY
  delete process.env.RAZORPAY_KEY_ID
  const db = await MongoMemoryReplSet.create({ binary: { version: '7.0.14' }, instanceOpts: [{ args: (process.platform === 'win32' ? [] : ['--nounixsocket']) }], replSet: { count: 1, storageEngine: 'wiredTiger' } })
  t.after(async () => { await mongoose.disconnect(); await db.stop() })
  await mongoose.connect(db.getUri())
  await Promise.all([Booking, User, Availability, Expert, Job, Mother, Notification, Service].map(model => model.init()))

  const rooms = new Map(), emails = [], googleCalls = []
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input)
    if (url.hostname === 'api.brevo.com') { emails.push(JSON.parse(options.body)); return Response.json({ messageId: 'demo' }, { status: 201 }) }
    if (url.hostname === 'api.daily.co') {
      const body = options.body ? JSON.parse(options.body) : undefined
      if (url.pathname === '/v1/meeting-tokens') return Response.json({ token: 'room-token' })
      if (url.pathname === '/v1/rooms') {
        if (rooms.has(body.name)) return Response.json({ error: 'invalid-request-error' }, { status: 400 })
        rooms.set(body.name, body.properties.exp)
        return Response.json({ name: body.name, url: 'https://garbhika.daily.co/' + body.name })
      }
      const name = url.pathname.split('/').at(-1)
      rooms.set(name, body.properties.exp)
      return Response.json({ name, url: 'https://garbhika.daily.co/' + name })
    }
    googleCalls.push(url.hostname + url.pathname)
    if (url.pathname.endsWith('/freeBusy')) return Response.json({ calendars: { primary: { busy: [] } } })
    return Response.json({}, { status: 500 })
  })

  const person = (name, role, extra = {}) => User.create({
    name, email: name + '@example.test', passwordHash: 'unused', emailVerified: true, status: 'active', role, profile: { completed: true }, ...extra,
  })
  const mother = await person('mother', 'mother', { googleSubject: 'google-subject-1' })
  const plain = await person('plainexpert', 'expert')
  const linked = await person('linkedexpert', 'expert')
  await Mother.create({ user: mother.id, consents: { terms: true, privacy: true }, credits: 10 })
  const professional = async (user, extra = {}) => {
    await Expert.create({ ...completeFields(user.id, { serviceTypes: ['nutrition'] }), accepting: true, verification: { status: 'approved' }, ...extra })
    await Availability.create({ expert: user.id, weekly: Array.from({ length: 7 }, (_, dow) => ({ dow, start: '00:00', end: '23:45' })), minNoticeH: 0, bufferMin: 0, maxPerDay: 20 })
    return Service.create({ expert: user.id, type: 'nutrition', title: 'Nutrition session', durationMin: 30, priceInr: 1200 })
  }
  const service = await professional(plain)
  const linkedService = await professional(linked, { googleCipher: encrypt({ calendarId: 'calendar', refreshToken: 'r', accessToken: 'a', expiresAt: Date.now() + DAY }) })

  const app = createApp()
  const as = (user, method, path) => request(app)[method]('/api' + path).set('Authorization', 'Bearer ' +
    jwt.sign({ sub: user.id, purpose: 'access', version: user.tokenVersion || 0 }, process.env.JWT_SECRET, { expiresIn: '15m', ...ACCESS_CLAIMS }))
  const day = offset => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10)
  const at = (offset, time) => `${day(offset)}T${time}:00+05:30`
  const book = (svc, startAt) => as(mother, 'post', '/bookings').send({ serviceId: svc.id, mode: 'instant', startAt, paymentKind: 'credit', acceptedTerms: true, reason: 'Nutrition appointment' })

  await t.test('Google sign-in is not offered and the endpoint refuses', async () => {
    const config = await request(app).get('/api/auth/google/config')
    assert.equal(config.body.clientId, '')
    const attempt = await request(app).post('/api/auth/google').set('Origin', ORIGIN).send({ credential: 'x', mode: 'signin' })
    assert.equal(attempt.status, 503)
  })

  await t.test('someone who signed up with Google can set a password and sign in', async () => {
    const asked = await request(app).post('/api/auth/forgot-password').send({ email: mother.email })
    assert.equal(asked.status, 200, JSON.stringify(asked.body))
    for (const job of await Job.find({ type: 'email', doneAt: null })) await deliver(job)
    const token = JSON.stringify(emails).match(/reset-password\?token=([a-f0-9]{64})/)?.[1]
    assert.ok(token, 'a reset link was emailed')
    const reset = await request(app).post('/api/auth/reset-password').send({ token, password: 'A new long passphrase 2027!' })
    assert.equal(reset.status, 200, JSON.stringify(reset.body))
    const login = await request(app).post('/api/auth/login').set('Origin', ORIGIN).send({ email: mother.email, password: 'A new long passphrase 2027!' })
    assert.equal(login.status, 200, JSON.stringify(login.body))
    assert.ok(login.body.token || login.body.accessToken, JSON.stringify(Object.keys(login.body)))
    mother.tokenVersion = (await User.findById(mother.id)).tokenVersion
  })

  await t.test('experts cannot connect a calendar while Google is off', async () => {
    const status = await as(plain, 'get', '/expert/google/status')
    assert.deepEqual(status.body, { enabled: false, connected: false, canCreateMeet: false })
    assert.equal((await as(plain, 'get', '/expert/google/connect')).status, 503)
  })

  await t.test('without a video key nobody can be booked, and the reason is clear', async () => {
    const refused = await book(service, at(3, '10:00'))
    assert.equal(refused.status, 409, JSON.stringify(refused.body))
    assert.match(refused.body.message || refused.body.error, /Video calls are not set up/)
    const directory = await request(app).get('/api/experts')
    assert.ok(directory.body.items.every(item => !item.bookable))
    const readiness = await as(plain, 'get', '/expert/profile/booking-readiness')
    assert.deepEqual(readiness.body.checks.filter(check => !check.done).map(check => check.key), ['video'])
  })

  process.env.DAILY_API_KEY = 'daily-test-key'
  let booking
  await t.test('an expert with no calendar is bookable and gets a video room', async () => {
    const directory = await request(app).get('/api/experts')
    assert.deepEqual(directory.body.items.map(item => item.bookable), [true, true])
    const reply = await book(service, at(3, '10:00'))
    assert.equal(reply.status, 201, JSON.stringify(reply.body))
    booking = await Booking.findById(reply.body.booking._id)
    assert.equal(booking.meeting?.revision, undefined)
    assert.equal(booking.roomUrl, 'https://garbhika.daily.co/garbhika-' + booking.id)
    assert.equal(await Job.countDocuments({ type: 'meet' }), 0)
  })

  await t.test('rescheduling moves the room closing time with the session', async () => {
    const before = rooms.get('garbhika-' + booking.id)
    const reply = await as(mother, 'post', `/bookings/${booking.id}/reschedule`).send({ startAt: at(6, '11:00') })
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    const moved = await Booking.findById(booking.id)
    assert.equal(moved.meeting?.revision, undefined)
    assert.equal(rooms.get('garbhika-' + booking.id), Math.floor((+moved.endAt + 3600000) / 1000))
    assert.ok(rooms.get('garbhika-' + booking.id) > before)
  })

  await t.test('both people can join the call from the website', async () => {
    await Booking.updateOne({ _id: booking.id }, { $set: { startAt: new Date(Date.now() + 5 * 60000), endAt: new Date(Date.now() + 35 * 60000) } })
    for (const user of [mother, plain]) {
      const reply = await as(user, 'get', `/bookings/${booking.id}/join-token`)
      assert.equal(reply.status, 200, JSON.stringify(reply.body))
      assert.equal(reply.body.token, 'room-token')
    }
  })

  await t.test('a calendar connected earlier is left alone', async () => {
    const reply = await book(linkedService, at(4, '10:00'))
    assert.equal(reply.status, 201, JSON.stringify(reply.body))
    assert.equal(reply.body.booking.meeting?.revision, undefined)
    assert.deepEqual(googleCalls, [])
  })

  const meetBooking = async (offset, meeting) => {
    const reply = await book(linkedService, at(offset, '12:00'))
    assert.equal(reply.status, 201, JSON.stringify(reply.body))
    await Booking.updateOne({ _id: reply.body.booking._id }, { $set: { meeting }, $unset: { roomUrl: 1, roomId: 1 } })
    return Booking.findById(reply.body.booking._id)
  }

  await t.test('a Meet link still waiting to be made becomes a Garbhika video session', async () => {
    const waiting = await meetBooking(5, { revision: 'waiting1', state: 'pending', notice: 'confirmed', noticePending: true })
    const job = await Job.create({ key: 'meet:waiting1', type: 'meet', payload: { bookingId: waiting.id, revision: 'waiting1' }, dueAt: new Date() })
    await deliver(job)
    assert.equal((await Booking.findById(waiting.id)).meeting?.revision, undefined)
    const told = await Notification.find({ dedupe: /^meet:waiting1:/ })
    assert.equal(told.length, 2)
    const sent = emails.length
    for (const notice of told) {
      await deliver(await Job.findOne({ key: 'email:' + notice.id }))
    }
    assert.equal(emails.length, sent + 2)
    assert.match(emails.at(-1).textContent, /Join the video call from your Garbhika dashboard/)
    assert.doesNotMatch(JSON.stringify(emails.slice(sent)), /meet\.google/)
    assert.deepEqual(googleCalls, [])
  })

  await t.test('a Meet link that already exists keeps working', async () => {
    const ready = await meetBooking(7, { revision: 'ready1', state: 'ready', url: 'https://meet.google.com/abc-defg-hij', noticePending: false })
    const list = await as(mother, 'get', '/care/bookings')
    assert.equal(list.body.items.find(item => item._id === ready.id).meeting.url, 'https://meet.google.com/abc-defg-hij')
    await Booking.updateOne({ _id: ready.id }, { $set: { startAt: new Date(Date.now() + 5 * 60000), endAt: new Date(Date.now() + 35 * 60000) } })
    const join = await as(mother, 'get', `/bookings/${ready.id}/join-token`)
    assert.equal(join.status, 409)
    assert.match(join.body.message || join.body.error, /Google Meet/)
  })

  await t.test('rescheduling an old Meet session moves it to the Garbhika video call', async () => {
    const old = await meetBooking(8, { revision: 'old1', state: 'ready', url: 'https://meet.google.com/abc-defg-hij', noticePending: false })
    const reply = await as(mother, 'post', `/bookings/${old.id}/reschedule`).send({ startAt: at(9, '13:00') })
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    const moved = await Booking.findById(old.id).select('+retiredMeetings')
    assert.equal(moved.meeting?.revision, undefined)
    assert.deepEqual(moved.retiredMeetings.map(item => item.revision), ['old1'])
    assert.ok(moved.roomUrl)
  })

  const boss = await person('boss', 'superadmin')
  const now = () => Math.floor(Date.now() / 1000)
  const flip = (change, user = boss) => as(user, 'put', '/admin/care/settings/google').send(change)
  const publicClientId = async () => (await request(app).get('/api/auth/google/config')).body.clientId

  await t.test('the admin settings page shows both switches off', async () => {
    const reply = await as(boss, 'get', '/admin/care/settings')
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    assert.deepEqual(reply.body.google, { signIn: { on: false, configured: true }, meet: { on: false, configured: true }, videoConfigured: true })
  })

  await t.test('only the main administrator, freshly signed in, can switch', async () => {
    for (const user of [mother, plain, await person('deputy', 'admin')]) assert.equal((await flip({ signIn: true }, user)).status, 403)
    const stale = jwt.sign({ sub: boss.id, purpose: 'access', version: 0, at: now() - 3600 }, process.env.JWT_SECRET, { expiresIn: '15m', ...ACCESS_CLAIMS })
    const old = await request(app).put('/api/admin/care/settings/google').set('Authorization', 'Bearer ' + stale).send({ signIn: true })
    assert.equal(old.status, 403)
    assert.equal(old.body.code, 'reauth_required')
    for (const bad of [{}, { signIn: 'true' }, { meet: 1 }]) assert.equal((await flip(bad)).status, 400)
    assert.equal(await publicClientId(), '')
    assert.equal(await Settings.countDocuments({ key: 'googleFeatures' }), 0)
  })

  await t.test('a switch cannot be turned on while its keys are missing', async () => {
    const id = process.env.GOOGLE_SIGN_IN_CLIENT_ID
    delete process.env.GOOGLE_SIGN_IN_CLIENT_ID
    const reply = await flip({ signIn: true })
    assert.equal(reply.status, 409)
    assert.match(reply.body.message || reply.body.error, /GOOGLE_SIGN_IN_CLIENT_ID/)
    process.env.GOOGLE_SIGN_IN_CLIENT_ID = id
  })

  await t.test('sign-in and Meet switch on separately, and the choice is kept', async () => {
    const reply = await flip({ signIn: true })
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    assert.equal(reply.body.google.signIn.on, true)
    assert.equal(reply.body.google.meet.on, false)
    assert.equal(await publicClientId(), 'test.apps.googleusercontent.com')
    assert.equal((await as(linked, 'get', '/expert/google/status')).body.enabled, false)
    assert.equal((await flip({ meet: true })).status, 200)
    assert.deepEqual((await as(linked, 'get', '/expert/google/status')).body, { enabled: true, connected: true, canCreateMeet: true })
    // A restarted server reads the same choice from the database.
    useGoogleChoices(undefined)
    await loadCarePolicy(true)
    assert.equal(await publicClientId(), 'test.apps.googleusercontent.com')
    assert.equal(await AuditLog.countDocuments({ action: 'settings.google' }), 2)
  })

  await t.test('with Meet on, a connected expert gets Meet again and others keep the video call', async () => {
    const meet = await book(linkedService, at(10, '10:00'))
    assert.equal(meet.status, 201, JSON.stringify(meet.body))
    assert.ok(meet.body.booking.meeting.revision)
    const own = await book(service, at(10, '15:00'))
    assert.equal(own.status, 201, JSON.stringify(own.body))
    assert.equal(own.body.booking.meeting?.revision, undefined)

    const pending = meet.body.booking.meeting.revision
    await Job.updateOne({ key: 'meet:' + pending }, { $set: { dueAt: new Date(Date.now() + 3600000) } })
    assert.equal((await flip({ meet: false, signIn: false })).status, 200)
    const job = await Job.findOne({ key: 'meet:' + pending })
    assert.ok(+job.dueAt <= Date.now(), 'the waiting session is picked up straight away')
    await deliver(job)
    assert.equal((await Booking.findById(meet.body.booking._id)).meeting?.revision, undefined)
    assert.equal(await publicClientId(), '')
  })

  await t.test('the saved switches win over the server setting', async () => {
    process.env.GOOGLE_ENABLED = 'true'
    assert.equal(await publicClientId(), '')
    delete process.env.GOOGLE_ENABLED
  })
})
