#!/usr/bin/env node
// Read-only check of a running deployment. Sends only GET and OPTIONS requests and changes nothing.
//
//   node scripts/smoke.mjs https://garbhika.com
//
// HTTP_URL=... sets the plain-http address when it is not the same host and default port.
// Exit code 0 when every check passes, 1 otherwise.
const base = (process.argv[2] || process.env.BASE_URL || '').replace(/\/$/, '')
if (!/^https?:\/\//.test(base)) {
  console.error('Usage: node scripts/smoke.mjs https://your-site')
  process.exit(2)
}
const https = base.startsWith('https://')
let failed = 0

async function get(path, options = {}) {
  const started = performance.now()
  const response = await fetch(base + path, { redirect: 'manual', signal: AbortSignal.timeout(15000), ...options })
  const text = await response.text()
  return { status: response.status, headers: response.headers, text, ms: Math.round(performance.now() - started) }
}
function json(response) { try { return JSON.parse(response.text) } catch { return null } }

async function check(name, run) {
  try {
    const problem = await run()
    if (problem) failed++
    console.log(`${problem ? 'FAIL' : 'PASS'}  ${name}${problem ? `: ${problem}` : ''}`)
  } catch (error) {
    failed++
    console.log(`FAIL  ${name}: ${error.cause?.code || error.message}`)
  }
}

let home
await check('home page loads', async () => {
  home = await get('/')
  if (home.status !== 200) return `status ${home.status}`
  if (!/text\/html/.test(home.headers.get('content-type') || '')) return 'not HTML'
})
await check('security headers on the website', () => {
  if (!home) return 'home page did not load'
  const missing = []
  if (home.headers.get('x-content-type-options') !== 'nosniff') missing.push('X-Content-Type-Options')
  if (!home.headers.get('x-frame-options') && !/frame-ancestors/.test(home.headers.get('content-security-policy') || '')) missing.push('framing protection')
  if (!home.headers.get('referrer-policy')) missing.push('Referrer-Policy')
  if (https && !home.headers.get('strict-transport-security')) missing.push('Strict-Transport-Security')
  if (missing.length) return `missing ${missing.join(', ')}`
})
if (https) await check('plain http is sent to https', async () => {
  const response = await fetch((process.env.HTTP_URL || base.replace('https://', 'http://')) + '/', { redirect: 'manual', signal: AbortSignal.timeout(15000) })
  if (![301, 308].includes(response.status) || !response.headers.get('location')?.startsWith('https://')) return `status ${response.status}`
})
await check('website files are compressed', async () => {
  const script = home?.text.match(/src="(\/assets\/[^"]+\.js)"/)?.[1]
  if (!script) return 'no built script found on the home page'
  const response = await get(script, { headers: { 'Accept-Encoding': 'gzip, br' } })
  if (response.status !== 200) return `status ${response.status}`
  if (!response.headers.get('content-encoding')) return 'sent uncompressed'
})
await check('API is alive', async () => {
  const response = await get('/api/health')
  if (response.status !== 200 || json(response)?.status !== 'ok') return `status ${response.status}`
})
await check('API is ready (database, encryption key, email)', async () => {
  const response = await get('/api/health/ready'), body = json(response)
  if (response.status !== 200) return `status ${response.status} ${JSON.stringify(body?.checks || {})}`
})
await check('public expert list answers', async () => {
  const response = await get('/api/experts')
  if (response.status !== 200 || !json(response)) return `status ${response.status}`
  if (response.ms > 3000) return `slow: ${response.ms} ms`
})
await check('signed-in data needs sign-in', async () => {
  for (const path of ['/api/auth/me', '/api/me', '/api/admin/stats', '/api/admin/users']) {
    const { status } = await get(path)
    if (status !== 401) return `${path} answered ${status}`
  }
})
await check('unknown API address gives a clean 404', async () => {
  const response = await get('/api/no-such-address')
  if (response.status !== 404 || !json(response)) return `status ${response.status}`
  if (/at .+\(.+:\d+:\d+\)|node_modules/.test(response.text)) return 'shows internal details'
})
await check('other websites cannot call the API with cookies', async () => {
  const response = await get('/api/experts', { method: 'OPTIONS', headers: { Origin: 'https://not-garbhika.example', 'Access-Control-Request-Method': 'GET' } })
  const allowed = response.headers.get('access-control-allow-origin')
  if (allowed === '*' || allowed === 'https://not-garbhika.example') return `allows ${allowed}`
})
await check('private files are not served', async () => {
  for (const path of ['/.env', '/.git/config', '/api/.env', '/backup.sql', '/package.json']) {
    const response = await get(path)
    // A single-page site answers unknown paths with its own page; that is fine, real file contents are not.
    if (response.status === 200 && !/^\s*<!doctype html/i.test(response.text)) return `${path} is served`
  }
})
await check('sitemap and public article pages', async () => {
  const map = await get('/sitemap.xml')
  if (map.status !== 200 || !map.text.includes('<urlset')) return `sitemap status ${map.status}`
  const article = map.text.match(/<loc>[^<]*?(\/(?:blog|glossary|knowledge-base)\/[^</]+\/?)<\/loc>/)?.[1]
  if (!article) return
  const page = await get(article)
  if (page.status !== 200) return `${article} status ${page.status}`
  if (/name="robots" content="noindex/.test(page.text)) return `${article} tells search engines not to list it`
})

console.log(failed ? `\n${failed} check(s) failed.` : '\nAll checks passed.')
process.exit(failed ? 1 : 0)
