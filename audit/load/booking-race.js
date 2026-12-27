// Many mothers try to book the very same slot at the same moment. Exactly one must succeed.
import http from 'k6/http'
import { Counter } from 'k6/metrics'
const data = JSON.parse(open(__ENV.LOAD_FIXTURE || './load-fixture.json'))
const BASE = __ENV.BASE || 'http://localhost:5000', USERS = Number(__ENV.USERS || 100), ROUNDS = Number(__ENV.ROUNDS || 5)
const won = new Counter('booked'), taken = new Counter('refused_409'), other = new Counter('other_status')
export const options = { scenarios: { race: { executor: 'per-vu-iterations', vus: USERS, iterations: ROUNDS, maxDuration: '5m' } }, thresholds: { booked: [`count==${ROUNDS}`] } }
export function setup() {
  // one future slot per round, taken from the real slot list
  const picks = []
  for (let r = 0; r < ROUNDS; r++) {
    const expert = data.experts[r], day = new Date(Date.now() + (40 + r) * 86400000 + 19800000).toISOString().slice(0, 10)
    const items = http.get(`${BASE}/api/experts/${expert.id}/slots?serviceId=${expert.service}&from=${day}&to=${day}`).json('items')
    picks.push({ serviceId: expert.service, startAt: items[10].startAt })
  }
  return { picks, start: Date.now() + 2000 }
}
export default function (ctx) {
  const slot = ctx.picks[__ITER], token = data.tokens[__VU - 1]
  const res = http.post(`${BASE}/api/bookings`, JSON.stringify({ acceptedTerms: true, reason: 'Race for one slot', mode: 'instant', paymentKind: 'credit', serviceId: slot.serviceId, startAt: slot.startAt }),
    { headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, responseCallback: http.expectedStatuses(201, 409), timeout: '60s' })
  if (res.status === 201) won.add(1); else if (res.status === 409) taken.add(1); else { other.add(1); console.log(res.status, String(res.body).slice(0, 200)) }
}
export function handleSummary(summary) { const out = {}; out[__ENV.OUT || 'race.json'] = JSON.stringify(summary); return out }
