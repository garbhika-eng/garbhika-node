import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reservedMinutes, slotWriteError } from '../src/care/booking-slots.js'

const at = time => new Date(`2030-01-01T${time}:00Z`)

test('a session holds every minute of its length and its buffer, and nothing more', () => {
  const minutes = reservedMinutes(at('10:00'), at('10:30'), 10)
  assert.equal(minutes.length, 40)
  assert.equal(minutes[0], at('10:00') / 60000)
  assert.equal(minutes.at(-1), at('10:39') / 60000)
})

test('back-to-back sessions share no minute; overlapping ones do', () => {
  const first = new Set(reservedMinutes(at('10:00'), at('10:30'), 0))
  assert.ok(!reservedMinutes(at('10:30'), at('11:00'), 0).some(m => first.has(m)))
  assert.ok(reservedMinutes(at('10:29'), at('11:00'), 0).some(m => first.has(m)))
})

test('a clash on the unique index is reported as "just booked"; other errors pass through', () => {
  for (const error of [{ code: 11000, keyPattern: { reservedMinutes: 1 }, message: '' }, { code: 11000, message: 'E11000 dup key: booking_minutes' }])
    assert.throws(() => slotWriteError(error), { status: 409, message: /just booked/ })
  const other = Object.assign(new Error('disk full'), { code: 14031 })
  assert.throws(() => slotWriteError(other), e => e === other)
  const otherIndex = Object.assign(new Error('E11000 dup key: email_1'), { code: 11000, keyPattern: { email: 1 } })
  assert.throws(() => slotWriteError(otherIndex), e => e === otherIndex)
})
