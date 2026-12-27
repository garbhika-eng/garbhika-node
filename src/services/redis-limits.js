// The Redis connection used for request counters, when REDIS_URL is set. It never blocks a request:
// while Redis is unreachable, commands fail at once and the caller counts somewhere else.
import { logger } from '../config/logger.js'

// One step, so two requests at the same instant cannot both read the old count.
const COUNT_HIT = `
local hits = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {hits, ttl}`

let connecting = null
let outageReported = false

export function reportRedisProblem(error) {
  if (outageReported) return
  outageReported = true
  logger.warn('Redis is not available for request limits; counting elsewhere until it returns.', { error: error?.message })
}

async function connect() {
  const { default: Redis } = await import('ioredis')
  const redis = new Redis(process.env.REDIS_URL, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    commandTimeout: 500,
    retryStrategy: attempt => Math.min(5000, attempt * 250),
  })
  redis.defineCommand('countHit', { numberOfKeys: 1, lua: COUNT_HIT })
  redis.on('error', reportRedisProblem)
  redis.on('ready', () => { outageReported = false })
  // Give the first caller a moment to get a live connection; after that nobody waits.
  await new Promise(resolve => {
    redis.once('ready', resolve)
    setTimeout(resolve, 500).unref()
  })
  return redis
}

/** The connected client, or null when Redis is not set up or not reachable right now. */
export async function limitRedis() {
  if (!process.env.REDIS_URL) return null
  connecting ||= connect()
  const redis = await connecting
  if (redis.status === 'ready') return redis
  reportRedisProblem()
  return null
}

export async function closeLimitRedis() {
  const redis = await connecting
  connecting = null
  redis?.disconnect()
}
