// Where request counts are kept, so that several API processes share them.
//   DatabaseStore - limits that guard an action (sign-in, codes, uploads, bookings...): kept in the database,
//                   so a restart of the API or of Redis does not reset them.
//   FastStore     - the broad limits on every request: kept in Redis when REDIS_URL is set.
// Either one falls back to counting in this process, so a limit is never switched off.
import mongoose from 'mongoose'
import { createHash } from 'node:crypto'
import { MemoryStore } from 'express-rate-limit'
import { limitRedis, reportRedisProblem } from './redis-limits.js'

export const RateCounter = mongoose.model('RateCounter', new mongoose.Schema({
  key: { type: String, unique: true },
  hits: Number,
  expiresAt: { type: Date, index: { expires: 0 } },
}))

export class DatabaseStore {
  localKeys = false

  constructor(name) {
    this.prefix = name + ':'
    this.memory = new MemoryStore()
  }

  init(options) {
    this.windowMs = options.windowMs
    this.memory.init(options)
  }

  // Addresses and account ids are not stored as they are.
  id(key) {
    return createHash('sha256').update(this.prefix + key).digest('hex')
  }

  async increment(key) {
    // Without a database (start-up, outage) the limit still applies to this process.
    if (mongoose.connection.readyState !== 1) return this.memory.increment(key)
    const now = new Date()
    const open = { $gt: ['$expiresAt', now] }
    const update = () => RateCounter.findOneAndUpdate({ key: this.id(key) }, [{ $set: {
      hits: { $cond: [open, { $add: ['$hits', 1] }, 1] },
      expiresAt: { $cond: [open, '$expiresAt', new Date(+now + this.windowMs)] },
    } }], { upsert: true, returnDocument: 'after', updatePipeline: true, lean: true })
    // Two first requests at the same instant can both try to create the counter; the second one retries.
    const row = await update().catch(error => { if (error.code !== 11000) throw error; return update() })
      .catch(() => null)
    return row ? { totalHits: row.hits, resetTime: row.expiresAt } : this.memory.increment(key)
  }

  async decrement(key) {
    if (mongoose.connection.readyState !== 1) return this.memory.decrement(key)
    await RateCounter.updateOne({ key: this.id(key), hits: { $gt: 0 } }, { $inc: { hits: -1 } })
  }

  async resetKey(key) {
    await this.memory.resetKey(key)
    if (mongoose.connection.readyState === 1) await RateCounter.deleteOne({ key: this.id(key) })
  }

  shutdown() {
    this.memory.shutdown()
  }
}

export class FastStore {
  localKeys = false

  constructor(name) {
    this.prefix = `garbhika:limit:${name}:`
    this.memory = new MemoryStore()
  }

  init(options) {
    this.windowMs = options.windowMs
    this.memory.init(options)
  }

  key(key) {
    return this.prefix + createHash('sha256').update(key).digest('hex')
  }

  async run(command, fallback) {
    const redis = await limitRedis()
    if (!redis) return fallback()
    try {
      return await command(redis)
    } catch (error) {
      reportRedisProblem(error)
      return fallback()
    }
  }

  increment(key) {
    return this.run(async redis => {
      const [hits, ttl] = await redis.countHit(this.key(key), this.windowMs)
      return { totalHits: Number(hits), resetTime: new Date(Date.now() + Number(ttl)) }
    }, () => this.memory.increment(key))
  }

  decrement(key) {
    return this.run(redis => redis.decr(this.key(key)), () => this.memory.decrement(key))
  }

  async resetKey(key) {
    await this.memory.resetKey(key)
    await this.run(redis => redis.del(this.key(key)), () => {})
  }

  shutdown() {
    this.memory.shutdown()
  }
}
