// Time-based one-time passwords (RFC 6238: HMAC-SHA1, 6 digits, 30 seconds), as used by authenticator apps.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
export const STEP_SECONDS = 30

export function base32Encode(buffer) {
  let bits = 0, value = 0, out = ''
  for (const byte of buffer) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5 }
  }
  return bits ? out + ALPHABET[(value << (5 - bits)) & 31] : out
}

export function base32Decode(text) {
  let bits = 0, value = 0
  const out = []
  for (const char of String(text).toUpperCase().replace(/[=\s]/g, '')) {
    const index = ALPHABET.indexOf(char)
    if (index < 0) throw new Error('Invalid base32')
    value = ((value << 5) | index) & 0xffffff
    bits += 5
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8 }
  }
  return Buffer.from(out)
}

export const newSecret = () => base32Encode(randomBytes(20))

export function totpAt(secret, step, digits = 6) {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const mac = createHmac('sha1', base32Decode(secret)).update(counter).digest()
  const offset = mac[mac.length - 1] & 15
  const number = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits
  return String(number).padStart(digits, '0')
}

export const currentStep = (now = Date.now()) => Math.floor(now / 1000 / STEP_SECONDS)

/** Returns the matching time step (allowing one step of clock drift either way), or null. */
export function matchTotp(secret, code, now = Date.now()) {
  const text = String(code || '').replace(/\s/g, '')
  if (!/^\d{6}$/.test(text)) return null
  const step = currentStep(now)
  for (const candidate of [step, step - 1, step + 1])
    if (timingSafeEqual(Buffer.from(totpAt(secret, candidate)), Buffer.from(text))) return candidate
  return null
}

export const otpauthUrl = (secret, account) =>
  `otpauth://totp/${encodeURIComponent('Garbhika:' + account)}?secret=${secret}&issuer=Garbhika&algorithm=SHA1&digits=6&period=${STEP_SECONDS}`

export function newRecoveryCodes(count = 10) {
  return Array.from({ length: count }, () => {
    const code = base32Encode(randomBytes(7)).slice(0, 10)
    return code.slice(0, 5) + '-' + code.slice(5)
  })
}
export const recoveryDigest = code =>
  createHash('sha256').update(String(code || '').toUpperCase().replace(/[^A-Z2-7]/g, '')).digest('hex')
