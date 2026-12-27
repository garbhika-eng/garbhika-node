// Background work: batches must not let older records hide newer ones.
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import Booking from '../src/models/Booking.js'
import { Note, Notification, Mother } from '../src/care/models.js'
import User from '../src/models/User.js'
import { tickJobs } from '../src/care/jobs.js'

const DAY = 86400000
const oid = () => new mongoose.Types.ObjectId()
let replica

before(async () => {
  Object.assign(process.env, { JWT_SECRET: 'jobs-'.padEnd(48, 'x'), NODE_ENV: 'test', HEALTH_DATA_KEY: 'cd'.repeat(32) })
  replica = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  await mongoose.connect(replica.getUri('jobs'))
  await Promise.all(Object.values(mongoose.models).map(model => model.init()))
})
after(async () => { await mongoose.disconnect(); await replica.stop() })

const completed = (expert, mother, daysAgo, index) => ({
  _id: oid(), expert, mother, user: mother, status: 'completed', name: 'Mother', email: 'm@example.test',
  preferredDate: new Date(Date.now() - daysAgo * DAY), dateKey: '2026-01-01', timeSlot: `slot-${index}`, expertKey: String(expert),
  endAt: new Date(Date.now() - daysAgo * DAY),
})

test('a missing session note is noticed even after more than 100 finished sessions', async () => {
  const expert = oid(), mother = oid()
  const done = Array.from({ length: 120 }, (_, i) => completed(expert, mother, 200 - i, i))
  const late = completed(expert, mother, 2, 'late')
  await Booking.collection.insertMany([...done, late])
  await Note.collection.insertMany(done.map(b => ({ booking: b._id, expert, mother, status: 'published' })))
  await tickJobs()
  await tickJobs()
  const alerts = await Notification.find({ type: 'note.overdue' })
  assert.deepEqual(alerts.map(a => String(a.payload.bookingId)), [String(late._id)])
  await tickJobs()
  assert.equal(await Notification.countDocuments({ type: 'note.overdue' }), 1, 'reminded once')
  assert.equal(await Booking.countDocuments({ status: 'completed', noteReminderAt: null }), 0)
})

test('accounts waiting on a booking do not stop other requested deletions', async () => {
  const make = async (name, days) => {
    const user = await User.create({ name, email: `${name}@example.test`, passwordHash: 'x', role: 'mother', emailVerified: true })
    await Mother.create({ user: user.id, deletionAt: new Date(Date.now() - days * DAY) })
    return user
  }
  for (let i = 0; i < 12; i++) {
    const waiting = await make(`waiting${i}`, 30)
    await Booking.collection.insertOne({ ...completed(oid(), waiting._id, -5, `up-${i}`), status: 'confirmed' })
  }
  const free = await make('free', 1)
  await tickJobs()
  assert.equal((await User.findById(free.id)).status, 'deleted')
  assert.equal(await User.countDocuments({ name: /^waiting/ }), 12, 'the others keep their accounts until their sessions end')
})
