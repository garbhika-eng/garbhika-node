// A mixed day on Garbhika: browsing, signed-in reading, journal writes and bookings.
import http from 'k6/http'
import { check, sleep } from 'k6'
import { Counter, Rate } from 'k6/metrics'
const data = JSON.parse(open(__ENV.LOAD_FIXTURE || './load-fixture.json'))
const BASE = __ENV.BASE || 'http://localhost:5000', PROFILE = __ENV.PROFILE || 'smoke'
const serverErrors = new Rate('server_errors'), limited = new Counter('limited_429'), bookingsMade = new Counter('bookings_made'), slotTaken = new Counter('slot_already_taken')
const ramp = steps => ({ executor: 'ramping-vus', startVUs: 1, stages: steps.map(([duration, target]) => ({ duration, target })), gracefulRampDown: '5s' })
const PROFILES = {
  smoke: { executor: 'constant-vus', vus: 2, duration: '30s' },
  baseline: { executor: 'constant-vus', vus: 10, duration: '90s' },
  load: ramp([['20s', 25], ['40s', 25], ['10s', 50], ['40s', 50], ['10s', 100], ['40s', 100]]),
  stress: ramp([['10s', 100], ['30s', 100], ['10s', 250], ['30s', 250], ['10s', 500], ['30s', 500], ['10s', 1000], ['30s', 1000]]),
  spike: ramp([['20s', 10], ['5s', 300], ['30s', 300], ['5s', 10], ['30s', 10]]),
  step: ramp([['10s', Number(__ENV.VUS || 100)], ['50s', Number(__ENV.VUS || 100)]]),
  soak: { executor: 'constant-vus', vus: 30, duration: __ENV.SOAK || '10m' },
}
export const options = {
  scenarios: { mixed: PROFILES[PROFILE] },
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max', 'count'],
  thresholds: {
    'http_req_duration{kind:public}': ['p(95)<200'], 'http_req_duration{kind:read}': ['p(95)<500'], 'http_req_duration{kind:write}': ['p(95)<800'],
    // Stop a stage that is clearly past breaking point instead of hammering it.
    server_errors: [{ threshold: 'rate<0.001' }, { threshold: 'rate<0.05', abortOnFail: true, delayAbortEval: '15s' }],
    http_req_duration: [{ threshold: 'p(95)<8000', abortOnFail: PROFILE === 'stress', delayAbortEval: '15s' }],
  },
}
const pick = list => list[Math.floor(Math.random() * list.length)]
const tomorrow = () => new Date(Date.now() + (1 + Math.floor(Math.random() * 30)) * 86400000 + 19800000).toISOString().slice(0, 10)
function send(method, path, kind, body, token, ok) {
  const res = http.request(method, BASE + path, body ? JSON.stringify(body) : null, {
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    tags: { kind, name: path.split('?')[0].replace(/[0-9a-f]{24}/g, ':id').replace(/-article-\d+/, '-article-:n') },
    responseCallback: http.expectedStatuses(...(ok || [200, 201, 304])), timeout: '30s',
  })
  serverErrors.add(res.status >= 500 || res.status === 0)
  if (res.status === 429) limited.add(1)
  check(res, { 'status is expected': r => (ok || [200, 201, 304]).includes(r.status) })
  return res
}
export default function () {
  const i = Math.floor(Math.random() * data.tokens.length), token = data.tokens[i], expert = pick(data.experts)
  const roll = Math.random()
  if (roll < 0.35) {
    const page = pick(['experts', 'list', 'article', 'slots'])
    if (page === 'experts') send('GET', '/api/experts', 'public')
    else if (page === 'list') send('GET', `/api/content/${pick(['blog', 'glossary', 'knowledge-base'])}`, 'public')
    else if (page === 'article') send('GET', `/api/content/blog/blog-article-${Math.floor(Math.random() * 40)}`, 'public')
    else { const day = tomorrow(); send('GET', `/api/experts/${expert.id}/slots?serviceId=${expert.service}&from=${day}&to=${day}`, 'public') }
  } else if (roll < 0.85) {
    send('GET', pick(['/api/me/dashboard', '/api/me/notifications', '/api/me/bookings', '/api/me/journal?limit=30', '/api/auth/me']), 'read', null, token)
  } else if (roll < 0.95) {
    send('POST', '/api/me/journal', 'write', { mood: 1 + Math.floor(Math.random() * 5), symptoms: [], note: 'A calm day with a short walk.', shared: false }, token)
  } else {
    const day = tomorrow()
    const slots = send('GET', `/api/experts/${expert.id}/slots?serviceId=${expert.service}&from=${day}&to=${day}`, 'public')
    const open = slots.status === 200 ? slots.json('items') : []
    if (open && open.length) {
      const made = send('POST', '/api/bookings', 'write', { acceptedTerms: true, reason: 'Load test session', serviceId: expert.service, mode: 'instant', paymentKind: 'credit', startAt: pick(open).startAt }, token, [201, 409])
      if (made.status === 201) bookingsMade.add(1)
      if (made.status === 409) slotTaken.add(1)
    }
  }
  sleep(0.5 + Math.random())
}
export function handleSummary(summary) {
  const out = {}
  out[__ENV.OUT || 'summary.json'] = JSON.stringify(summary)
  return out
}
