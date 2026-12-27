import { createHash, randomBytes } from 'node:crypto'
import jwt from 'jsonwebtoken'

export const sha256 = (value) => createHash('sha256').update(value).digest('hex')

export const ACCESS_CLAIMS = { issuer: 'garbhika-api', audience: 'garbhika-web' }

// Every token this API signs uses HS256. During a secret rotation, tokens signed with
// JWT_SECRET_PREVIOUS are still accepted until that variable is removed.
export function verifyToken(token, options = {}) {
  const settings = { algorithms: ['HS256'], ...options }
  try {
    return jwt.verify(token, process.env.JWT_SECRET, settings)
  } catch (error) {
    const previous = process.env.JWT_SECRET_PREVIOUS
    if (!previous || error.message !== 'invalid signature') throw error
    return jwt.verify(token, previous, settings)
  }
}

// Random single-use token for password reset. Only the hash is stored, so a database leak cannot be used to reset accounts.
export function createResetToken() {
  const token = randomBytes(32).toString('hex')
  return { token, hash: sha256(token), expires: new Date(Date.now() + 30 * 60 * 1000) }
}

// Signed token for newsletter unsubscribe links. It carries the email and a purpose so it cannot be used as a login token.
export function unsubscribeToken(email) {
  return jwt.sign({ email, purpose: 'unsubscribe' }, process.env.JWT_SECRET)
}

export function readUnsubscribeToken(token) {
  const payload = verifyToken(token)
  if (payload.purpose !== 'unsubscribe' || !payload.email) throw new Error('Invalid token')
  return payload.email
}
