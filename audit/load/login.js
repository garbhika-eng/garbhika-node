// Sign-in cost: password hashing is deliberately slow, so this finds how many sign-ins a core can take.
import http from 'k6/http'
import { check } from 'k6'
const data = JSON.parse(open(__ENV.LOAD_FIXTURE || './load-fixture.json'))
const BASE = __ENV.BASE || 'http://localhost:5000'
export const options = { scenarios: { signin: { executor: 'constant-vus', vus: Number(__ENV.VUS || 10), duration: __ENV.DURATION || '45s' } }, summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max', 'count'] }
export default function () {
  const email = data.emails[(__VU * 1000 + __ITER) % data.emails.length]
  const res = http.post(`${BASE}/api/auth/login`, JSON.stringify({ email, password: data.password }), { headers: { 'Content-Type': 'application/json' }, timeout: '60s' })
  check(res, { 'signed in': r => r.status === 200 && Boolean(r.json('token')) })
}
export function handleSummary(summary) { const out = {}; out[__ENV.OUT || 'login.json'] = JSON.stringify(summary); return out }
