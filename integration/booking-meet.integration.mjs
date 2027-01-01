import assert from 'node:assert/strict'
import { completeFields } from '../test/complete-profile.js'
import { test } from 'node:test'
import jwt from 'jsonwebtoken'
import mongoose from 'mongoose'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import request from 'supertest'
import { createApp } from '../src/app.js'
import Booking from '../src/models/Booking.js'
import User from '../src/models/User.js'
import { Availability, Expert, Job, Mother, Notification, Service } from '../src/care/models.js'
import { decrypt, encrypt } from '../src/care/security.js'
import { deliver } from '../src/care/jobs.js'
import { reconcileMeetingJobs } from '../src/care/booking-meet.js'
import { reservedMinutes } from '../src/care/booking-slots.js'
import { ACCESS_CLAIMS } from '../src/services/tokens.js'
// These tests cover the Google features, which are off unless switched on.
process.env.GOOGLE_ENABLED = 'true'

test('overlapping transactional bookings, Google Meet retries, Garbhika emails, reschedule and cancellation', { timeout: 90000 }, async t => {
  process.env.JWT_SECRET = 'garbhika-booking-integration-test-secret'
  process.env.BREVO_API_KEY = 'test-api-key'
  process.env.BREVO_SENDER_EMAIL = 'sessions@garbhika.test'
  process.env.CLIENT_URL = 'https://garbhika.test'
  const db = await MongoMemoryReplSet.create({ binary:{version:"7.0.14"}, instanceOpts: [{args: (process.platform==='win32'?[]:['--nounixsocket'])}], replSet:{count:1,storageEngine:'wiredTiger'} })
  t.after(async () => { await mongoose.disconnect(); await db.stop() })
  await mongoose.connect(db.getUri())
  await Promise.all([Booking, User, Availability, Expert, Job, Mother, Notification, Service].map(model => model.init()))
  assert.ok((await Booking.listIndexes()).some(index => index.name === 'booking_minutes' && index.unique))

  const accounts = await Promise.all(['first', 'second', 'expert'].map((name, index) =>
    User.create({
      name, email: name + '@example.test', passwordHash: 'unused', emailVerified: true, status: 'active',
      role: index === 2 ? 'expert' : 'mother', profile: { completed: true },
    })))
  const [first, second, expert] = accounts
  for (const user of [first, second]) {
    await Mother.create({ user: user.id, consents: { terms: true, privacy: true }, credits: 2 })
  }
  await Expert.create({
    ...completeFields(expert.id, { serviceTypes: ['nutrition'] }), accepting: true, verification: { status: 'approved' },
    googleCipher: encrypt({ calendarId: 'expert-calendar', refreshToken: 'test-refresh-token', accessToken: 'expired-token', expiresAt: Date.now() - 1000 }),
  })
  const service = await Service.create({ expert: expert.id, type: 'nutrition', title: 'Nutrition session', durationMin: 45, priceInr: 1200 })
  await Availability.create({
    expert: expert.id, weekly: Array.from({ length: 7 }, (_, dow) => ({ dow, start: '08:00', end: '20:00' })),
    minNoticeH: 0, bufferMin: 0,
  })

  const events = new Map(), emails = []
  let eventInserts = 0, refreshRequests = 0
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input)
    if (url.hostname === 'api.brevo.com') {
      emails.push(JSON.parse(options.body))
      return Response.json({ messageId: 'demo' }, { status: 201 })
    }
    if (url.hostname === 'oauth2.googleapis.com') {
      refreshRequests++
      assert.equal(options.body.get('refresh_token'), 'test-refresh-token')
      return Response.json({ access_token: 'test-access-token', expires_in: 3600 })
    }
    assert.equal(url.hostname, 'www.googleapis.com')
    assert.equal(options.headers.Authorization, 'Bearer test-access-token')
    if (url.pathname.endsWith('/freeBusy')) {
      return Response.json({ calendars: { primary: { busy: [] } } })
    }
    const event = url.pathname.split('/').at(-1)
    if (options.method === 'POST') {
      const payload = JSON.parse(options.body)
      assert.equal(url.searchParams.get('sendUpdates'), 'none')
      assert.equal(url.searchParams.get('conferenceDataVersion'), '1')
      assert.equal(payload.attendees, undefined)
      assert.equal(payload.visibility, 'private')
      assert.equal(payload.conferenceData.createRequest.conferenceSolutionKey.type, 'hangoutsMeet')
      eventInserts++
      events.set(payload.id, { ...payload, status: 'confirmed',
        hangoutLink: `https://meet.google.com/abc-defg-${eventInserts === 1 ? 'hij' : 'xyz'}` })
      return Response.json({ status: 'confirmed', conferenceData: { createRequest: { status: { statusCode: 'pending' } } } })
    }
    if (options.method === 'DELETE') {
      assert.equal(url.searchParams.get('sendUpdates'), 'none')
      events.delete(event)
      return new Response(null, { status: 204 })
    }
    return events.has(event) ? Response.json(events.get(event)) : Response.json({}, { status: 404 })
  })

  const app = createApp()
  const as = (user, method, path) => request(app)[method]('/api' + path).set('Authorization', 'Bearer ' +
    jwt.sign({ sub: user.id, purpose: 'access', version: 0 }, process.env.JWT_SECRET, { expiresIn: '15m', ...ACCESS_CLAIMS }))
  const day = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10)
  const start = (hour, offset = 3) => day(offset) + 'T' + hour + ':00+05:30'
  const book = (user, hour) => as(user, 'post', '/bookings').send({
    serviceId: service.id, mode: 'instant', startAt: start(hour),
    paymentKind: 'credit', acceptedTerms: true, reason: 'Nutrition appointment',
  })

  const replies = await Promise.all([book(first, '10:00'), book(second, '10:15')])
  assert.deepEqual(replies.map(reply => reply.status).sort(), [201, 409])
  const winnerIndex = replies.findIndex(reply => reply.status === 201)
  const winner = accounts[winnerIndex], other = accounts[1 - winnerIndex]
  const booked = replies[winnerIndex].body.booking
  const blocked = replies[1 - winnerIndex]
  assert.match(blocked.body.error || blocked.body.message, /just booked|overlaps|just made/i)
  assert.equal(await Booking.countDocuments(), 1)
  const storedCalendar = await Expert.findOne({ user: expert.id }).select('+googleCipher')
  assert.equal(decrypt(storedCalendar.googleCipher).accessToken, 'test-access-token')
  assert.equal((await Mother.findOne({ user: winner.id })).credits, 1)
  assert.equal((await Mother.findOne({ user: other.id })).credits, 2)
  const occupied = await Booking.findById(booked._id).select('+reservedMinutes')
  const crossing = new Date(+occupied.startAt + 20 * 60000)
  const occupiedCopy = occupied.toObject()
  delete occupiedCopy._id
  await assert.rejects(() => Booking.create({ ...occupiedCopy, timeSlot: '11:59',
    reservedMinutes: reservedMinutes(crossing, new Date(+crossing + 45 * 60000), 0),
  }), error => error.code === 11000 && error.keyPattern.reservedMinutes === 1)

  const expectMeetInDashboard = async (user, link) => {
    const list = await as(user, 'get', '/care/bookings')
    assert.equal(list.status, 200)
    assert.equal(list.body.items[0].meeting.url, link)
    assert.equal(list.body.items[0].reservedMinutes, undefined)
  }
  const sync = async booking => {
    const task = await Job.findOne({ key: 'meet:' + booking.meeting.revision })
    assert.ok(task)
    await assert.rejects(() => deliver(task), /preparing the link/)
    await deliver(task)
    await deliver(task)
    const notifications = await Notification.find({ 'payload.meetingRevision': booking.meeting.revision })
    assert.equal(notifications.length, 2)
    return notifications
  }
  const sendBookingEmails = notifications => Promise.all(notifications.map(async notification => {
    const task = await Job.findOne({ key: 'email:' + notification.id })
    await deliver(task)
  }))

  assert.equal(booked.meeting.state, 'pending')
  assert.equal(await Notification.countDocuments({ type: 'booking.confirmed' }), 0)
  const notices = await sync(booked)
  assert.equal(eventInserts, 1)
  assert.equal(refreshRequests, 1)
  const meet = 'https://meet.google.com/abc-defg-hij'
  await expectMeetInDashboard(winner, meet)
  await expectMeetInDashboard(expert, meet)
  assert.deepEqual((await as(other, 'get', '/care/bookings')).body.items, [])
  await sendBookingEmails(notices)
  assert.equal(emails.length, 2)
  for (const email of emails) {
    assert.deepEqual(email.sender, { name: 'Garbhika', email: 'sessions@garbhika.test' })
    assert.match(email.subject, /Session confirmed/)
    assert.ok(email.textContent.includes(meet) && email.textContent.includes('Nutrition session') && email.textContent.includes('Time (IST)'))
  }

  const moved = await as(winner, 'post', '/bookings/' + booked._id + '/reschedule').send({ startAt: start('12:00', 4) })
  assert.equal(moved.status, 200, JSON.stringify(moved.body))
  assert.notEqual(moved.body.booking.meeting.revision, booked.meeting.revision)
  await reconcileMeetingJobs(new Date())
  await deliver(await Job.findOne({ key: 'meet-delete:' + booked.meeting.revision }))
  assert.equal(events.size, 0)
  const rescheduleNotices = await sync(moved.body.booking)
  await sendBookingEmails(rescheduleNotices)
  assert.match(emails[2].subject, /rescheduled/)
  assert.ok(emails[2].textContent.includes('https://meet.google.com/abc-defg-xyz'))
  await sendBookingEmails(notices)
  assert.equal(emails.length, 4, 'stale confirmation should be skipped')

  const cancelled = await as(winner, 'post', '/bookings/' + booked._id + '/cancel').send({ reason: 'Change of plans' })
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body))
  assert.equal(cancelled.body.booking.meeting.url, undefined)
  await reconcileMeetingJobs(new Date())
  await deliver(await Job.findOne({ key: 'meet-delete:' + moved.body.booking.meeting.revision }))
  assert.equal(events.size, 0)
  assert.equal(await Booking.exists({ _id: booked._id, 'retiredMeetings.0': { $exists: true } }), null)
  const rebooked = await as(other, 'post', '/bookings').send({
    serviceId: service.id, mode: 'instant', startAt: start('12:00', 4), paymentKind: 'credit',
    acceptedTerms: true, reason: 'Nutrition appointment',
  })
  assert.equal(rebooked.status, 201, JSON.stringify(rebooked.body))
})
