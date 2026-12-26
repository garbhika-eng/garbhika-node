import onboardingRoutes from './care/onboarding.js'
import featureV2Routes from './care/feature-v2.js'
import express from 'express'
import { renderSitemap } from './routes/render-sitemap.js'
import mongoose from 'mongoose'
import careRoutes from './care/routes.js'
import enhancementRoutes from './care/enhancements.js'
import googleRoutes from './care/google.js'
import channelRoutes from './care/channels.js'
import receiptRoutes from './care/receipts.js'
import groupRoutes from './care/groups.js'
import documentRoutes from './care/documents.js'
import { paymentWebhook } from './care/payments.js'
import { videoWebhook } from './care/video.js'
import cors from 'cors'
import helmet from 'helmet'
import morgan from 'morgan'
import rateLimit from 'express-rate-limit'
import authRoutes from './routes/auth.routes.js'
import publicRoutes from './routes/public.routes.js'
import contentRoutes from './routes/content.routes.js'
import articleRoutes from './content/routes.js'
import customerRoutes from './routes/customer.routes.js'
import expertPhotoRoutes from './care/expert-photo.js'
import adminRoutes from './routes/admin.routes.js'
import { requireAdmin, requireAuth } from './middleware/auth.js'
import { errorHandler, notFound } from './middleware/error.js'
import { ensureBody, requestId } from './middleware/requestId.js'

morgan.token('id', (req) => req.id)
morgan.token('safe-url', (req) => req.path || '/')

// Larger quotas apply only to the explicitly enabled staging load-test deployment.
function stagingLoadLimit(name, normalLimit, loadTestLimit) {
  if (process.env.GARBHIKA_DEPLOYMENT !== 'staging' ||
      process.env.GARBHIKA_STAGING_LOAD_TEST !== 'true') {
    return normalLimit
  }
  const configured = process.env[name]
  if (configured === undefined) return loadTestLimit
  const limit = Number(configured)
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error(`${name} must be a positive integer.`)
  }
  return limit
}

export function createApp() {
  const app = express()
  // Number of reverse proxies in front of the API (Render/Heroku = 1; Cloudflare + host = 2).
  const hops = Number(process.env.TRUST_PROXY ?? 1)
  if (!Number.isInteger(hops) || hops < 0 || hops > 4) throw new Error('TRUST_PROXY must be an integer from 0 to 4.')
  app.set('trust proxy', hops)
  const origins = (process.env.CLIENT_URL || 'http://localhost:5173').split(',').map((o) => o.trim()).filter(Boolean)
  app.use(requestId)
  app.use(helmet())
  app.get('/sitemap.xml', renderSitemap)
  app.use(cors({ origin: origins, credentials: true }))
  app.post('/api/webhooks/razorpay',express.raw({type:'application/json',limit:'1mb'}),paymentWebhook)
  app.post('/api/webhooks/video',express.raw({type:'application/json',limit:'1mb'}),videoWebhook)
  // Files are the only large requests: accept them on the upload routes alone, and only after sign-in.
  app.post(['/api/care/documents', '/api/expert/profile/verification-image', '/api/expert/profile/photo'],
    requireAuth, express.json({ limit: '15mb' }))
  app.post('/api/admin/care/content/images', requireAuth, requireAdmin, express.json({ limit: '8mb' }))
  app.use(express.json({ limit: '1mb' }))
  app.use(ensureBody)
  app.use(morgan(process.env.NODE_ENV === 'production' ? ':id :remote-addr :method :safe-url :status :res[content-length] - :response-time ms' : 'dev'))
  // Keep liveness/readiness probes independent of public API rate limits.
  app.get('/api/health', (_req, res) => res.json({ status: 'ok', service: 'garbhika-api' }))
  app.get('/api/health/ready', (_req, res) => {
    const databaseReady = mongoose.connection.readyState === 1
    const healthKeyReady = process.env.NODE_ENV !== 'production' || /^[a-fA-F0-9]{64}$/.test(process.env.HEALTH_DATA_KEY || '')
    const emailReady = Boolean(process.env.BREVO_API_KEY && process.env.BREVO_SENDER_EMAIL)
    const privateStorageReady = !process.env.AWS_S3_BUCKET || Boolean(process.env.AWS_KMS_KEY_ID)
    const integrations = {
      email: emailReady ? 'configured' : 'not_configured',
      privateDocumentStorage: process.env.AWS_S3_BUCKET ? (privateStorageReady ? 'configured' : 'misconfigured') : 'using_encrypted_database_storage',
      googleCalendarAndMeet: process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_REDIRECT_URI ? 'configured' : 'not_configured',
      payments: process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET ? 'configured' : 'not_configured',
      video: process.env.DAILY_API_KEY ? 'configured' : 'not_configured',
      pushNotifications: process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY ? 'configured' : 'not_configured',
    }
    const ready = databaseReady && healthKeyReady && (process.env.NODE_ENV !== 'production' || emailReady) && privateStorageReady
    const checks = {
      database: databaseReady ? 'ready' : 'unavailable',
      healthDataEncryption: healthKeyReady ? 'ready' : 'unavailable',
      email: emailReady ? 'ready' : 'unavailable',
      privateDocumentStorage: privateStorageReady ? 'ready' : 'misconfigured',
      integrations,
    }
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready', service: 'garbhika-api', checks })
  })
  app.use('/api', rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: stagingLoadLimit('GARBHIKA_LOAD_API_LIMIT', 900, 30000),
    standardHeaders: 'draft-8',
    legacyHeaders: false
  }))
  // Background account synchronization is a read; keep the strict quota for login/OTP mutations.
  const strict = (limit, windowMs = 60 * 60 * 1000) => rateLimit({ windowMs, limit, standardHeaders: 'draft-8', legacyHeaders: false })
  app.post('/api/inquiries', strict(10))
  app.post(['/api/newsletter/subscribe', '/api/community/join'], strict(20))
  app.post('/api/auth/forgot-password', strict(8))
  app.post('/api/auth/admin/login', strict(10, 15 * 60 * 1000))
  app.post(['/api/care/documents', '/api/expert/profile/verification-image'], strict(60))
  app.get('/api/experts/:id/slots', strict(
    stagingLoadLimit('GARBHIKA_LOAD_SLOTS_LIMIT', 300, 12000), 15 * 60 * 1000
  ))
  // Every signed-in page load renews the session, so renewal has its own quota and never uses up sign-in attempts.
  app.post('/api/auth/refresh', strict(stagingLoadLimit('GARBHIKA_LOAD_REFRESH_LIMIT', 300, 6000), 15 * 60 * 1000))
  app.use('/api/auth', rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: stagingLoadLimit('GARBHIKA_LOAD_AUTH_LIMIT', 30, 500),
    skip: req => (req.method === 'GET' && ['/me', '/google/config'].includes(req.path)) ||
      (req.method === 'POST' && ['/refresh', '/logout'].includes(req.path))
  }), authRoutes)
  app.post('/api/expert/profile/photo', strict(20))
  app.use('/api', expertPhotoRoutes)
  app.use('/api', articleRoutes)
  app.use('/api',documentRoutes)
  app.use('/api',groupRoutes)
  app.use('/api',receiptRoutes)
  app.use('/api',channelRoutes)
  app.use('/api',googleRoutes)
  app.use('/api', onboardingRoutes)
  app.use('/api', featureV2Routes)
  app.use('/api', enhancementRoutes)
  app.use('/api/bookings', rateLimit({windowMs:15*60*1000,limit:90}))
  app.use('/api', careRoutes)
  app.use('/api', publicRoutes)
  app.use('/api', contentRoutes)
  app.use('/api/me', customerRoutes)
  app.use('/api/admin', adminRoutes)
  app.use(notFound)
  app.use(errorHandler)
  return app
}
