import assert from 'node:assert/strict'
import { completeFields } from '../test/complete-profile.js'
import { test } from 'node:test'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'
import request from 'supertest'
import { createApp } from '../src/app.js'
import Booking from '../src/models/Booking.js'
import User from '../src/models/User.js'
import { Availability, Expert, Group, Service } from '../src/care/models.js'
import { encrypt } from '../src/care/security.js'
import { checkSlot, slotsFor } from '../src/care/booking.js'
// These tests cover the Google features, which are off unless switched on.
process.env.GOOGLE_ENABLED = 'true'

test('the fast expert directory avoids Google lookups while live slots honor calendar conflicts and daily limits', { timeout: 90000 }, async t => {
  process.env.JWT_SECRET = 'garbhika-directory-test-secret'
  const db = await MongoMemoryServer.create({ binary:{version:"7.0.14"}, instance: { args: (process.platform === 'win32' ? [] : ['--nounixsocket']) } })
  t.after(async () => { await mongoose.disconnect(); await db.stop() })
  await mongoose.connect(db.getUri())
  await Promise.all([Booking, User, Availability, Expert, Group, Service].map(model => model.init()))

  const users = await Promise.all(Array.from({ length: 4 }, (_, index) => User.create({
    name: `Expert ${index}`, email: `expert-${index}@example.test`, passwordHash: 'unused',
    role: 'expert', status: 'active', emailVerified: true,
  })))
  const day = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10)
  const date = day(2)
  const start = (hhmm, day = date) => new Date(day + 'T' + hhmm + ':00+05:30')
  const services = []
  for (const [index, user] of users.entries()) {
    await Expert.create({
      ...completeFields(user.id, { serviceTypes: ['nutrition'] }), accepting: true, verification: { status: 'approved' },
      createdAt: new Date(Date.UTC(2025, 0, index + 1)),
      googleCipher: encrypt({ calendarId: 'calendar', accessToken: 'test-access-token', expiresAt: Date.now() + 3600000 }),
    })
    services.push(await Service.create({
      expert: user.id, type: 'nutrition', title: 'Nutrition session', durationMin: 30, priceInr: 1200, active: true,
    }))
    await Availability.create({
      expert: user.id, minNoticeH: 0, bufferMin: 0, maxPerDay: 8,
      weekly: Array.from({ length: 7 }, (_, dow) => ({ dow, start: '09:00', end: '12:00' })),
    })
  }
  await Booking.create({
    expert: users[0].id, expertKey: users[0].id, service: services[0].id,
    status: 'confirmed', name: 'Test customer', email: 'customer@example.test',
    preferredDate: start('09:00'), dateKey: date, timeSlot: '09:00', startAt: start('09:00'), endAt: start('09:30'),
  })
  await Group.create({ host: users[0].id, status: 'live', title: 'Test group', startAt: start('09:30'), durationMin: 30 })
  let busyLookups = 0
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    assert.equal(new URL(input).pathname, '/calendar/v3/freeBusy')
    busyLookups++
    await new Promise(resolve => setTimeout(resolve, 45))
    const wanted = JSON.parse(options.body).timeMin === start('00:00').toISOString()
    return Response.json({ calendars: { primary: { busy: wanted ? [
      { start: start('10:00').toISOString(), end: start('10:30').toISOString() },
    ] : [] } } })
  })

  const api = request(createApp())
  const listPath = '/api/experts?date=' + date
  const t0 = performance.now()
  const fast = await api.get(listPath + '&includeAvailability=false&limit=4')
  const fastMs = Math.round(performance.now() - t0)
  assert.equal(fast.status, 200)
  assert.equal(fast.body.items.length, 4)
  assert.equal(busyLookups, 0)

  const t1 = performance.now()
  const live = await api.get(listPath + '&limit=4')
  const liveMs = Math.round(performance.now() - t1)
  assert.equal(live.status, 200)
  assert.equal(live.body.items[0].nextAvailable, start('10:30').toISOString())
  assert.equal(busyLookups, 4)

  const directory = await api.get(listPath + '&includeAvailability=false&limit=2&page=2')
  assert.equal(directory.status, 200)
  assert.equal(busyLookups, 4)
  assert.equal(directory.body.total, 4)
  assert.deepEqual(directory.body.items.map(item => item.user.name), ['Expert 2', 'Expert 3'])
  assert.ok(directory.body.items.every(item => item.bookable && item.nextAvailable === null && item.services.length === 1))

  const chosen = '/api/experts/' + users[0].id + '/slots?serviceId=' + services[0].id + '&from=' + date + '&to=' + date
  const slots = await api.get(chosen)
  assert.equal(slots.status, 200)
  assert.deepEqual(slots.body.items.map(item => item.startAt), ['10:30', '11:00', '11:30'].map(time => start(time).toISOString()))
  await assert.rejects(checkSlot(services[0], start('09:00')), /overlaps another booking/)
  await assert.rejects(checkSlot(services[0], start('09:30')), /overlaps a group session/)
  await assert.rejects(checkSlot(services[0], start('10:00')), /conflicts with Google Calendar/)
  await Availability.updateOne({ expert: users[0].id }, { $set: { maxPerDay: 1, allowInstant: false } })
  assert.deepEqual((await api.get(chosen)).body.items, [])
  assert.deepEqual(await slotsFor(users[0].id, services[0].id, date, date, { forRequest: true }), [])
  assert.ok((await slotsFor(users[0].id, services[0].id, day(3), day(3), { forRequest: true })).length > 0)
  console.log(`Fixture benchmark: directory with live calendar lookups ${liveMs}ms, profile-only directory ${fastMs}ms.`)
})
