import 'dotenv/config'
import { loadHealthKey } from './care/storage.js'
import { attachRealtime } from './care/realtime.js'
import { startJobs } from './care/jobs.js'
import { createApp } from './app.js'
import { connectDatabase } from './config/db.js'
import { provisionAdmin } from './services/admin.js'
import { logger } from './config/logger.js'
import Booking from './models/Booking.js'
import User from './models/User.js'

const port = Number(process.env.PORT || 5000)
const missing = ['MONGODB_URI', 'JWT_SECRET'].filter(
  (name) => !process.env[name],
)
if (missing.length) {
  logger.error(`Missing required environment variables: ${missing.join(', ')}`)
  process.exit(1)
}
if (process.env.JWT_SECRET.length < 32)
  logger.warn(
    'JWT_SECRET is shorter than 32 characters. Use a longer random value in production.',
  )

async function start() {
  if (process.env.NODE_ENV === 'production') {
    if (process.env.OTP_DEV_BYPASS === 'true')
      throw new Error('OTP_DEV_BYPASS must be false in production.')
    if (!process.env.BREVO_API_KEY || !process.env.BREVO_SENDER_EMAIL)
      throw new Error(
        'Production requires BREVO_API_KEY and BREVO_SENDER_EMAIL.',
      )
    if (!process.env.CLIENT_URL?.split(',').every(origin => origin.trim().startsWith('https://')))
      throw new Error('Production requires an HTTPS CLIENT_URL.')
    if (process.env.JWT_SECRET.length < 32)
      throw new Error(
        'Production requires a JWT_SECRET of at least 32 characters.',
      )
    if (!process.env.HEALTH_DATA_KEY && !process.env.HEALTH_DATA_KMS_CIPHERTEXT)
      throw new Error('Production requires an encrypted health-data key configuration.')
    if (process.env.AWS_S3_BUCKET && !process.env.AWS_KMS_KEY_ID)
      throw new Error('Production private S3 storage requires AWS_KMS_KEY_ID.')
  }
  await loadHealthKey()
  if (process.env.NODE_ENV === 'production' && !/^[a-fA-F0-9]{64}$/.test(process.env.HEALTH_DATA_KEY || ''))
    throw new Error('Production health-data encryption key is unavailable or invalid.')
  const connection=await connectDatabase()
  const hello=await connection.db.admin().command({hello:1})
  if(!hello.setName && hello.msg!=='isdbgrid') throw new Error('Garbhika requires a transaction-capable MongoDB replica set or Atlas cluster.')
  const duplicateAdminUsernames = await User.aggregate([
    { $match: { adminUsername: { $type: 'string' } } },
    { $group: { _id: '$adminUsername', count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 10 },
  ])
  if (duplicateAdminUsernames.length) {
    const names = duplicateAdminUsernames.map(item => item._id).join(', ')
    throw new Error(`Duplicate admin usernames must be resolved before startup: ${names}`)
  }
  // Build the staff username unique index before enabling staff account creation.
  await User.createIndexes()
  await Booking.createIndexes()
  await provisionAdmin()
  const stopJobs = await startJobs()
  const server = createApp().listen(port, () =>
    logger.info(`Garbhika API running on port ${port}`),
  )
  await attachRealtime(server)
  const shutdown = (signal) => {
    logger.info(`${signal} received, shutting down`)
    stopJobs()
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(1), 10000).unref()
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

start().catch((error) => {
  logger.error('Failed to start Garbhika API', { error: error.message })
  process.exit(1)
})
