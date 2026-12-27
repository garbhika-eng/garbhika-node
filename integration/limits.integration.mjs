// Request limits: values, headers, reset, many callers at once, spoofed addresses, and Redis up, down and back.
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import mongoose from 'mongoose'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { checkLimitSettings, limitFor } from '../src/config/limits.js'
import { RateCounter } from '../src/services/limit-store.js'
import { closeLimitRedis } from '../src/services/redis-limits.js'
import { configurationWarnings } from '../src/config/security-checks.js'
import { signAccessToken } from '../src/care/security.js'
import User from '../src/models/User.js'

const ORIGIN = 'http://localhost:5173'
let replica

before(async () => {
  Object.assign(process.env, { JWT_SECRET: 'limits-'.padEnd(48, 'x'), NODE_ENV: 'test', CLIENT_URL: ORIGIN, TRUST_PROXY: '1' })
  replica = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  await mongoose.connect(replica.getUri('limits'))
  await RateCounter.createIndexes()
})
after(async () => {
  await closeLimitRedis()
  await mongoose.disconnect()
  await replica.stop()
})
beforeEach(async () => {
  await RateCounter.deleteMany({})
  for (const key of Object.keys(process.env)) if (key.startsWith('RATE_LIMIT_') || key === 'REDIS_URL') delete process.env[key]
})

const inquiry = (app, ip) => request(app).post('/api/inquiries').set('X-Forwarded-For', ip).set('Origin', ORIGIN).send({})
const health = (app, ip) => request(app).get('/api/content/blog').set('X-Forwarded-For', ip)

test('each limit can be changed by a setting, and a mistyped one stops the start', () => {
  assert.deepEqual(limitFor('sign-up', {}), { limit: 5, windowMs: 3600000 })
  assert.deepEqual(limitFor('sign-up', { RATE_LIMIT_SIGN_UP: '12/60' }), { limit: 12, windowMs: 60000 })
  for (const bad of ['12', 'many/60', '0/60', '5/0', '-1/60'])
    assert.throws(() => limitFor('sign-up', { RATE_LIMIT_SIGN_UP: bad }), /RATE_LIMIT_SIGN_UP/, bad)
  assert.deepEqual(checkLimitSettings({ RATE_LIMIT_SIGNUP: '1/1' }), ['RATE_LIMIT_SIGNUP'])
})

test('below, at and above the limit: the headers count down, 429 says when to return, and the window reopens', async () => {
  process.env.RATE_LIMIT_INQUIRY = '3/2'
  const app = createApp()
  const first = await inquiry(app, '10.0.0.1')
  assert.notEqual(first.status, 429)
  assert.match(first.headers['ratelimit-policy'], /"inquiry"; q=3; w=2/)
  await inquiry(app, '10.0.0.1')
  assert.notEqual((await inquiry(app, '10.0.0.1')).status, 429, 'the third is at the limit')
  const over = await inquiry(app, '10.0.0.1')
  assert.equal(over.status, 429)
  assert.ok(Number(over.headers['retry-after']) >= 1 && Number(over.headers['retry-after']) <= 2, over.headers['retry-after'])
  assert.ok(!JSON.stringify([over.body, over.headers]).includes('10.0.0.1'), 'no address or internal key in the answer')
  assert.notEqual((await inquiry(app, '10.0.0.2')).status, 429, 'another address has its own count')
  await new Promise(resolve => setTimeout(resolve, 2200))
  assert.notEqual((await inquiry(app, '10.0.0.1')).status, 429, 'the window reopened')
})

test('many requests at the same instant, across two processes, are counted exactly', async () => {
  process.env.RATE_LIMIT_INQUIRY = '10/60'
  const apps = [createApp(), createApp()]
  const replies = await Promise.all(Array.from({ length: 30 }, (_, i) => inquiry(apps[i % 2], '10.0.1.1')))
  assert.equal(replies.filter(r => r.status !== 429).length, 10)
})

test('a made-up X-Forwarded-For does not give a new count: only the address added by the proxy is used', async () => {
  process.env.RATE_LIMIT_INQUIRY = '2/60'
  const app = createApp()
  const statuses = []
  for (let i = 0; i < 4; i++) statuses.push((await inquiry(app, `198.51.100.${i}, 10.0.2.1`)).status)
  assert.deepEqual(statuses.map(s => s === 429), [false, false, true, true])
})

test('signed-out callers are limited by address; signed-in ones by account, reads and changes apart', async () => {
  Object.assign(process.env, { RATE_LIMIT_PUBLIC: '3/60', RATE_LIMIT_READ: '4/60', RATE_LIMIT_WRITE: '2/60' })
  const app = createApp()
  const user = await User.create({ name: 'Limit', email: 'limit@example.test', passwordHash: 'x', role: 'mother', emailVerified: true })
  const bearer = 'Bearer ' + signAccessToken(user)
  const anonymous = []
  for (let i = 0; i < 4; i++) anonymous.push((await health(app, '10.0.3.1')).status)
  assert.deepEqual(anonymous, [200, 200, 200, 429])
  const reads = []
  for (let i = 0; i < 5; i++) reads.push((await health(app, '10.0.3.1').set('Authorization', bearer)).status)
  assert.deepEqual(reads, [200, 200, 200, 200, 429], 'the signed-in account has its own, larger, read count')
  assert.equal((await health(app, '10.0.3.9').set('Authorization', bearer)).status, 429, 'it follows the account to another address')
  const writes = []
  for (let i = 0; i < 3; i++) writes.push((await request(app).post('/api/me/nothing').set('Authorization', bearer).set('X-Forwarded-For', '10.0.3.1').send({})).status)
  assert.deepEqual(writes.map(s => s === 429), [false, false, true])
  assert.equal((await health(app, '10.0.3.1').set('Authorization', 'Bearer forged.token.here')).status, 429, 'a forged token counts as signed out')
})

test('the health check is never limited', async () => {
  process.env.RATE_LIMIT_PUBLIC = '1/60'
  const app = createApp()
  for (let i = 0; i < 5; i++) assert.equal((await request(app).get('/api/health')).status, 200)
})

const freePort = () => new Promise(resolve => {
  const server = createServer().listen(0, () => { const { port } = server.address(); server.close(() => resolve(port)) })
})
async function startRedis(port) {
  const child = spawn('redis-server', ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'], { stdio: 'ignore' })
  for (let i = 0; i < 100; i++) {
    if (spawnSync('redis-cli', ['-p', String(port), 'ping']).stdout?.toString().includes('PONG')) return child
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('redis-server did not start')
}
const stop = child => new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM') })
const redisCli = (port, ...args) => spawnSync('redis-cli', ['-p', String(port), ...args]).stdout.toString().trim()
const noRedis = spawnSync('redis-server', ['--version']).status !== 0

test('Redis: processes share the count; if Redis stops the limit stays on; it is used again when back', { skip: noRedis && 'redis-server is not installed' }, async () => {
  const port = await freePort()
  let server = await startRedis(port)
  try {
    Object.assign(process.env, { REDIS_URL: `redis://127.0.0.1:${port}`, RATE_LIMIT_PUBLIC: '4/60' })
    const apps = [createApp(), createApp()]
    const shared = []
    for (let i = 0; i < 5; i++) shared.push((await health(apps[i % 2], '10.0.4.1')).status)
    assert.deepEqual(shared, [200, 200, 200, 200, 429])
    const keys = redisCli(port, '--scan', '--pattern', 'garbhika:*').split('\n').filter(Boolean)
    assert.equal(keys.length, 1)
    assert.ok(!keys[0].includes('10.0.4.1'), 'the address is not stored as it is')
    const ttl = Number(redisCli(port, 'pttl', keys[0]))
    assert.ok(ttl > 0 && ttl <= 60000, `every counter expires (${ttl})`)

    await stop(server)
    const down = []
    for (let i = 0; i < 6; i++) down.push((await health(apps[0], '10.0.4.2')).status)
    assert.deepEqual(down, [200, 200, 200, 200, 429, 429], 'counted in the process: requests work and stay limited')

    server = await startRedis(port)
    await new Promise(resolve => setTimeout(resolve, 1500))
    await health(apps[0], '10.0.4.3')
    assert.equal(redisCli(port, '--scan', '--pattern', 'garbhika:*').split('\n').filter(Boolean).length, 1, 'Redis is used again')
  } finally {
    await closeLimitRedis()
    await stop(server)
  }
})

test('Redis with its memory full: requests still work and stay limited', { skip: noRedis && 'redis-server is not installed' }, async () => {
  const port = await freePort()
  const server = await startRedis(port)
  try {
    redisCli(port, 'config', 'set', 'maxmemory-policy', 'noeviction')
    redisCli(port, 'config', 'set', 'maxmemory', '1')
    Object.assign(process.env, { REDIS_URL: `redis://127.0.0.1:${port}`, RATE_LIMIT_PUBLIC: '2/60' })
    const app = createApp()
    const statuses = []
    for (let i = 0; i < 4; i++) statuses.push((await health(app, '10.0.6.1')).status)
    assert.deepEqual(statuses, [200, 200, 429, 429])
    assert.equal(redisCli(port, 'dbsize'), '0')
  } finally {
    await closeLimitRedis()
    await stop(server)
  }
})

test('risky Redis addresses are named at start-up', () => {
  const warn = url => configurationWarnings({ NODE_ENV: 'production', REDIS_URL: url }).filter(w => w.startsWith('REDIS_URL')).length
  assert.equal(warn('redis://:long-secret@127.0.0.1:6379'), 0)
  assert.equal(warn('redis://127.0.0.1:6379'), 1)
  assert.equal(warn('redis://:long-secret@cache.example.net:6379'), 1)
  assert.equal(warn('rediss://:long-secret@cache.example.net:6379'), 0)
})

test('limits that guard an action do not depend on Redis at all', async () => {
  Object.assign(process.env, { REDIS_URL: 'redis://127.0.0.1:1', RATE_LIMIT_INQUIRY: '2/60' })
  const statuses = []
  for (let i = 0; i < 3; i++) statuses.push((await inquiry(createApp(), '10.0.5.1')).status)
  assert.deepEqual(statuses.map(s => s === 429), [false, false, true])
  await closeLimitRedis()
})
