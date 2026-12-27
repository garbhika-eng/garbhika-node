// Settings that are allowed but risky. Each one is logged at start-up so it cannot go unnoticed.
import { mfaRequiredByPolicy } from '../services/mfa-policy.js'

const PLACEHOLDER = /change[-_ ]?me|replace[-_ ]?with|your[-_ ]|example|secret123|password/i

export function configurationWarnings(env = process.env) {
  const warnings = []
  const production = env.NODE_ENV === 'production'
  if (env.JWT_SECRET && PLACEHOLDER.test(env.JWT_SECRET)) warnings.push('JWT_SECRET looks like a placeholder. Generate a random value.')
  if (!production) return warnings
  if (!mfaRequiredByPolicy()) warnings.push('ADMIN_MFA=optional: administrator accounts can sign in with a password alone.')
  const uri = String(env.MONGODB_URI || '')
  const local = /@?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?[/,]/.test(uri + '/')
  if (uri && !local && !uri.startsWith('mongodb+srv://') && !/[?&](tls|ssl)=true/.test(uri))
    warnings.push('MONGODB_URI points to another machine without TLS. Add tls=true or use mongodb+srv.')
  if (uri && !/\/\/[^/]*@/.test(uri)) warnings.push('MONGODB_URI has no username: the database appears to run without authentication.')
  if (env.REDIS_URL) {
    const redis = URL.canParse(env.REDIS_URL) ? new URL(env.REDIS_URL) : null
    const localRedis = ['localhost', '127.0.0.1', '[::1]'].includes(redis?.hostname)
    if (!redis?.password) warnings.push('REDIS_URL has no password. Set requirepass in Redis and put it in the URL.')
    if (redis && !localRedis && redis.protocol !== 'rediss:') warnings.push('REDIS_URL points to another machine without TLS. Use rediss://.')
  }
  if (!env.RAZORPAY_KEY_ID)
    warnings.push(env.UNPAID_BOOKINGS === 'allow'
      ? 'UNPAID_BOOKINGS=allow: paid sessions are confirmed without payment because payments are not configured.'
      : 'Payments are not configured: customers cannot book paid sessions online; administrators can book for them. UNPAID_BOOKINGS=allow confirms them without payment.')
  if (!env.CLAMAV_HOST && !env.CLAMAV_SOCKET) warnings.push('No virus scanner is configured (CLAMAV_HOST): uploaded PDF files are stored unscanned.')
  // Not refused, so an existing server still starts; the administrator password should be changed.
  if (env.ADMIN_PASSWORD && !env.ADMIN_PASSWORD_HASH && env.ADMIN_PASSWORD.length < 12)
    warnings.push('ADMIN_PASSWORD is shorter than 12 characters. Use a longer one.')
  if (env.HEALTH_DATA_KEY_PREVIOUS) warnings.push('HEALTH_DATA_KEY_PREVIOUS is set: finish the key rotation and remove it.')
  if (env.JWT_SECRET_PREVIOUS) warnings.push('JWT_SECRET_PREVIOUS is set: remove it once the old tokens have expired.')
  return warnings
}
