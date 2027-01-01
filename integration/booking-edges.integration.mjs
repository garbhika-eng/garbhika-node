// Booking cases that go wrong in real life: bad times, leave, clashes, and two actions at the same moment.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import request from 'supertest'
import { createWorld, quiet } from '../audit/api/world.mjs'
// These tests cover the Google features, which are off unless switched on.
process.env.GOOGLE_ENABLED = 'true'

test('booking edge cases', { timeout: 120000 }, async t => {
  quiet()
  const world = await createWorld()
  t.after(() => world.stop())
  const { app, M, Booking, users, ids, token, day } = world
  // Bookings need the expert's Google Calendar: connect it with a made-up token and answer Google's part here.
  const { encrypt } = await import('../src/care/security.js')
  await M.Expert.updateOne({ user: users.expert.id }, { $set: { googleCipher: encrypt({ calendarId: 'expert-calendar', refreshToken: 'test', accessToken: 'test', expiresAt: Date.now() + 3600000 }) } })
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input)
    assert.equal(url.hostname, 'www.googleapis.com', 'the test must not reach any other service')
    return Response.json(url.pathname.endsWith('/freeBusy') ? { calendars: { primary: { busy: [] } } } : { status: 'confirmed' })
  })
  const call = (user, method, path, body) => request(app)[method]('/api' + path).set('Authorization', 'Bearer ' + token(user)).send(body)
  const at = (offset, time) => `${day(offset)}T${time}:00+05:30`
  const book = (user, startAt) => call(user, 'post', '/bookings', { serviceId: ids.service, mode: 'instant', startAt, paymentKind: 'credit', acceptedTerms: true, reason: 'Nutrition appointment' })
  const credits = async user => (await M.Mother.findOne({ user: user.id })).credits
  const count = () => Booking.countDocuments()
  const { mother, otherMother, expert, admin } = users
  const booked = async (user, offset, time) => {
    const reply = await book(user, at(offset, time))
    assert.equal(reply.status, 201, JSON.stringify(reply.body))
    return reply.body.booking
  }
  const refused = async startAt => {
    const before = [await count(), await credits(mother)]
    const reply = await book(mother, startAt)
    assert.ok(reply.status >= 400 && reply.status < 500, `${startAt} was answered ${reply.status}`)
    assert.deepEqual([await count(), await credits(mother)], before, 'a refused booking must change nothing')
  }

  await t.test('a time in the past, outside working hours, or not a real date is refused', async () => {
    await refused(at(-1, '10:00'))
    await refused(at(8, '05:00'))
    await refused(at(8, '21:30'))
    await refused('2027-02-30T10:00:00+05:30')
    await refused('soon')
    await booked(mother, 8, '10:00') // control: the same request with a good time works
  })

  await t.test('no booking on a day the expert has marked as leave', async () => {
    await M.Availability.updateOne({ expert: expert.id }, { $set: { overrides: [{ date: day(7), closed: true }] } })
    await refused(at(7, '10:00'))
    await M.Availability.updateOne({ expert: expert.id }, { $set: { overrides: [] } })
    await booked(mother, 7, '10:00') // control: once the leave is removed the same time can be booked
  })

  await t.test('the same request sent twice at once books once and takes one credit', async () => {
    const before = await credits(mother)
    const replies = await Promise.all([book(mother, at(9, '09:00')), book(mother, at(9, '09:00'))])
    assert.deepEqual(replies.map(r => r.status).sort(), [201, 409])
    assert.equal(await credits(mother), before - 1)
  })

  await t.test('rescheduling onto a taken time is refused and the booking stays where it was', async () => {
    const mine = await booked(mother, 10, '10:00')
    await booked(otherMother, 10, '12:00')
    const reply = await call(mother, 'post', `/bookings/${mine._id}/reschedule`, { startAt: at(10, '12:00') })
    assert.equal(reply.status, 409, JSON.stringify(reply.body))
    const stored = await Booking.findById(mine._id)
    assert.equal(+stored.startAt, +new Date(at(10, '10:00')))
    assert.ok(!stored.rescheduled)
  })

  await t.test('cancelling twice at once gives the credit back once', async () => {
    const mine = await booked(mother, 11, '10:00')
    const before = await credits(mother)
    const replies = await Promise.all([1, 2].map(() => call(mother, 'post', `/bookings/${mine._id}/cancel`, { reason: 'plans changed' })))
    assert.equal(replies.filter(r => r.status === 200).length, 1, replies.map(r => r.status).join())
    assert.ok(replies.every(r => [200, 409].includes(r.status)))
    assert.equal(await credits(mother), before + 1)
  })

  await t.test('cancel and reschedule at the same moment leave one consistent result', async () => {
    for (const time of ['10:00', '14:00', '16:00']) {
      const mine = await booked(mother, 12, time)
      const before = await credits(mother)
      const [cancel, move] = await Promise.all([
        call(mother, 'post', `/bookings/${mine._id}/cancel`, { reason: 'plans changed' }),
        call(mother, 'post', `/bookings/${mine._id}/reschedule`, { startAt: at(13, time) }),
      ])
      assert.ok([200, 400, 409].includes(cancel.status) && [200, 400, 409].includes(move.status), `${cancel.status} ${move.status}`)
      const stored = await Booking.findById(mine._id)
      if (stored.status === 'confirmed') {
        assert.equal(move.status, 200)
        assert.equal(await credits(mother), before, 'a booking that is still on keeps its credit')
      } else {
        assert.equal(stored.status, 'cancelled_by_mother')
        assert.equal(cancel.status, 200)
        assert.equal(await credits(mother), before + 1)
      }
    }
  })

  await t.test('status changes that make no sense are refused', async () => {
    const past = await Booking.findById(ids.done)
    assert.equal((await call(mother, 'post', `/bookings/${ids.done}/cancel`, { reason: 'too late' })).status, 409)
    assert.equal((await call(mother, 'post', `/bookings/${ids.done}/reschedule`, { startAt: at(14, '10:00') })).status, 400)
    const future = await booked(mother, 14, '11:00')
    assert.equal((await call(expert, 'post', `/bookings/${future._id}/complete-meet`, {})).status, 409, 'not before it has ended')
    assert.equal((await call(admin, 'post', `/admin/bookings/${future._id}/complete`, { reason: 'early' })).status, 409)
    assert.equal((await call(expert, 'post', `/bookings/${future._id}/accept`, { startAt: at(14, '11:00') })).status, 409)
    assert.equal((await call(mother, 'post', `/bookings/${future._id}/choose`, { startAt: at(14, '11:00') })).status, 400)
    assert.equal((await Booking.findById(ids.done)).status, past.status)
    assert.equal((await Booking.findById(future._id)).status, 'confirmed')
  })
})
