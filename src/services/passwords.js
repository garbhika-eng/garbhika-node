// Password rules in one place: length, well-known passwords, and (optionally) passwords seen in data breaches.
// There are no composition rules and no forced periodic changes, following NIST SP 800-63B and OWASP ASVS.
import bcrypt from 'bcryptjs'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { assert, passwordOk } from '../utils/validation.js'
import { logger } from '../config/logger.js'

export const PRIVILEGED_MINIMUM = 12

let common
function commonPasswords() {
  // Source: SecLists "100k-most-used-passwords-NCSC" (MIT), filtered to entries of 8 characters or more.
  common ??= new Set(readFileSync(new URL('../data/common-passwords.txt', import.meta.url), 'utf8').split(/\r?\n/).filter(Boolean))
  return common
}

export function isCommonPassword(password, context = []) {
  const value = String(password).toLowerCase()
  if (commonPasswords().has(value) || /^(.)\1*$/.test(value)) return true
  // The account's own name or email (with a few digits or symbols added) is the first thing an attacker tries.
  const own = context.filter(Boolean).flatMap(item => {
    const text = String(item).toLowerCase()
    return [text, text.split('@')[0], text.replace(/\s+/g, '')]
  }).concat('garbhika').filter(word => word.length >= 3)
  return own.some(word => value.startsWith(word) && /^[\d\W_]*$/.test(value.slice(word.length)))
}

const breachCheckOn = () => {
  const setting = String(process.env.PASSWORD_BREACH_CHECK || '').toLowerCase()
  return setting === 'on' || (setting !== 'off' && process.env.NODE_ENV === 'production')
}

// Have I Been Pwned range API: only the first five characters of the SHA-1 leave this server.
export async function isBreachedPassword(password) {
  if (!breachCheckOn()) return false
  const digest = createHash('sha1').update(String(password)).digest('hex').toUpperCase()
  try {
    const response = await fetch('https://api.pwnedpasswords.com/range/' + digest.slice(0, 5), {
      headers: { 'Add-Padding': 'true', 'User-Agent': 'garbhika-api' },
      signal: AbortSignal.timeout(2500),
    })
    if (!response.ok) throw new Error('status ' + response.status)
    const suffix = digest.slice(5)
    return (await response.text()).split('\n').some(line => {
      const [candidate, count] = line.trim().split(':')
      return candidate === suffix && Number(count) > 0
    })
  } catch (error) {
    // An outage at the breach service must not stop people signing up; the local list above still applies.
    logger.warn('Breached-password check unavailable', { error: error.message })
    return false
  }
}

export async function assertNewPassword(password, { privileged = false, context = [] } = {}) {
  const minimum = privileged ? PRIVILEGED_MINIMUM : 8
  assert(passwordOk(password) && password.length >= minimum,
    `Password must be at least ${minimum} characters and no more than 72 UTF-8 bytes.`)
  assert(!isCommonPassword(password, context) && !await isBreachedPassword(password),
    'This password is too easy to guess or has appeared in a data breach. Choose a different one.')
}

// Comparing against a dummy hash keeps "unknown account" and "wrong password" equally slow.
const DUMMY_HASH = bcrypt.hashSync('garbhika-no-such-account', 12)
export async function verifyPasswordFor(user, password) {
  if (!user?.passwordHash) {
    await bcrypt.compare(String(password), DUMMY_HASH)
    return false
  }
  return user.verifyPassword(password)
}
