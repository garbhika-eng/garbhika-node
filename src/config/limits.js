// Every request limit of the API, in one place. Any of them can be changed in the server's settings,
// without touching the code:
//   RATE_LIMIT_<NAME>=<how many>/<seconds>      e.g. RATE_LIMIT_SIGN_UP=10/3600
// <NAME> is the name below in capitals with "_" for "-".
const DEFAULTS = {
  // Everything under /api: signed-out callers by network address, signed-in ones by account.
  public: [120, 60],
  read: [300, 60],
  write: [60, 60],
  // Sign-in and accounts
  auth: [30, 900],                    // all sign-in addresses, per network address
  'admin-login': [10, 900],
  refresh: [300, 900],
  'login-fail': [5, 900],             // wrong passwords per account from one address or known browser
  'login-fail-account': [20, 900],    // wrong passwords per account from anywhere
  'sign-up': [5, 3600],
  'expert-apply': [10, 3600],
  'code-send': [3, 900],              // email codes per account
  'code-resend': [3, 3600],
  'forgot-password': [8, 3600],       // per network address
  'forgot-password-account': [3, 3600],
  'reset-password': [5, 900],
  // Public forms and lookups
  inquiry: [5, 3600],
  subscribe: [20, 3600],
  feedback: [30, 3600],
  search: [60, 60],
  slots: [300, 900],
  // Actions by a signed-in account
  upload: [10, 60],
  'upload-address': [60, 3600],
  photo: [20, 3600],
  bookings: [90, 900],                // all booking addresses, per network address
  'booking-create': [10, 60],
  'booking-cancel': [10, 60],
  review: [10, 3600],
  report: [5, 60],
  'report-hour': [30, 3600],
  message: [40, 60],
  'community-post': [20, 3600],
  'refund-request': [20, 3600],
  export: [10, 3600],
  push: [30, 3600],
}

export const limitNames = Object.keys(DEFAULTS)
const variableFor = name => 'RATE_LIMIT_' + name.toUpperCase().replaceAll('-', '_')

export function limitFor(name, env = process.env) {
  if (!DEFAULTS[name]) throw new Error(`Unknown request limit: ${name}`)
  const value = env[variableFor(name)]
  if (!value) return { limit: DEFAULTS[name][0], windowMs: DEFAULTS[name][1] * 1000 }
  const [, limit, seconds] = /^\s*(\d{1,9})\s*\/\s*(\d{1,7})\s*$/.exec(value) || []
  if (!Number(limit) || !Number(seconds)) throw new Error(`${variableFor(name)} must look like 10/3600 (how many, then seconds).`)
  return { limit: Number(limit), windowMs: Number(seconds) * 1000 }
}

/** Throws on a malformed setting and names any RATE_LIMIT_ setting that does nothing. */
export function checkLimitSettings(env = process.env) {
  limitNames.forEach(name => limitFor(name, env))
  const known = new Set(limitNames.map(variableFor))
  return Object.keys(env).filter(key => key.startsWith('RATE_LIMIT_') && !known.has(key))
}
