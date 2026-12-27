// The data migration script must bring old records up to date, keep every record, and be safe to run again.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import mongoose from 'mongoose'
import { MongoMemoryReplSet } from 'mongodb-memory-server'

test('care-migrate updates old records, deletes nothing and can run twice', { timeout: 120000 }, async t => {
  const db = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
  t.after(async () => { await mongoose.disconnect(); await db.stop() })
  const uri = db.getUri('garbhika_migration')
  await mongoose.connect(uri, { autoIndex: false })
  const users = mongoose.connection.db.collection('users')
  await users.insertMany(Array.from({ length: 12 }, (_, i) => ({ name: 'Old ' + i, email: `old${i}@example.test`, role: 'user' })))
  await users.insertOne({ name: 'Already new', email: 'new@example.test', role: 'expert', status: 'pending' })
  const script = fileURLToPath(new URL('../scripts/care-migrate.mjs', import.meta.url))
  const run = () => promisify(execFile)(process.execPath, [script], { cwd: tmpdir(), env: { PATH: process.env.PATH, MONGODB_URI: uri } })

  assert.match((await run()).stdout, /Migrated 12 customer roles/)
  assert.match((await run()).stdout, /Migrated 0 customer roles/)
  assert.equal(await users.countDocuments(), 13)
  assert.equal(await users.countDocuments({ role: 'mother', status: 'active' }), 12)
  assert.equal(await users.countDocuments({ role: 'expert', status: 'pending' }), 1)
})
