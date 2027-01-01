// Preloaded for load runs only: stands in for Google Calendar, so no outside service is called.
// Each stubbed call takes about 80 ms, like a short round trip to the real service.
// The load data uses connected calendars, so the Google features are switched on for the run.
process.env.GOOGLE_ENABLED = 'true'
const real = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = String(input?.url || input)
  if (/^https:\/\/(www|oauth2)\.googleapis\.com\//.test(url)) {
    await new Promise(resolve => setTimeout(resolve, 80))
    const body = url.includes('/token') ? { access_token: 'load', expires_in: 3600 } : { calendars: { primary: { busy: [] } } }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  return real(input, init)
}
