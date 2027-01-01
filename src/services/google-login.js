import { createPublicKey } from 'node:crypto'
import jwt from 'jsonwebtoken'
import { assert, validEmail } from '../utils/validation.js'
import { googleSignInEnabled } from '../config/features.js'

const issuer = ['https://accounts.google.com', 'accounts.google.com']
const jwksUrl = 'https://www.googleapis.com/oauth2/v3/certs'
let cachedKeys = new Map()
let expiresAt = 0
let fetchingKeys

export function googleLoginClientId() {
  return googleSignInEnabled() ? process.env.GOOGLE_SIGN_IN_CLIENT_ID?.trim() || '' : ''
}

async function signingKeys() {
  if (Date.now() < expiresAt) return cachedKeys
  fetchingKeys ??= (async () => {
    const response = await fetch(jwksUrl, {
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    })
    if (!response.ok) throw new Error('Could not fetch Google signing keys.')
    const { keys } = await response.json()
    const publicKeys = new Map(keys
      .filter(key => key.kty === 'RSA' && key.alg === 'RS256' && key.use === 'sig')
      .map(key => [key.kid, createPublicKey({ key, format: 'jwk' })]))
    if (!publicKeys.size) throw new Error('Google returned no usable signing keys.')
    const maxAge = Number(/max-age=(\d+)/i.exec(response.headers.get('cache-control') || '')?.[1] || 60)
    cachedKeys = publicKeys
    expiresAt = Date.now() + Math.min(maxAge, 3600) * 1000
    return publicKeys
  })().finally(() => { fetchingKeys = undefined })
  return fetchingKeys
}

export async function verifyGoogleCredential(credential, clientId) {
  const message = 'Google sign-in could not be verified. Please try again.'
  assert(typeof credential === 'string' && credential.length <= 8192, message, 400)
  const decoded = jwt.decode(credential, { complete: true })
  assert(decoded?.header.alg === 'RS256' && typeof decoded.header.kid === 'string', message, 401)
  const key = (await signingKeys()).get(decoded.header.kid)
  assert(key, message, 401)

  let claims
  try {
    claims = jwt.verify(credential, key, { algorithms: ['RS256'], issuer, audience: clientId })
  } catch {
    assert(false, message, 401)
  }
  assert(claims.aud === clientId && (!claims.azp || claims.azp === clientId) &&
    typeof claims.exp === 'number' && typeof claims.sub === 'string' &&
    claims.sub.length > 0 && claims.sub.length <= 255, message, 401)
  return claims
}

export function authoritativeGoogleEmail(claims) {
  if (claims.email_verified !== true || !validEmail(claims.email)) return null
  const email = claims.email.trim().toLowerCase()
  return email.endsWith('@gmail.com') || (typeof claims.hd === 'string' && claims.hd.length > 0) ? email : null
}
