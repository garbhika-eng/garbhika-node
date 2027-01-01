import { Router } from 'express'
import jwt from 'jsonwebtoken'
import { randomUUID } from 'node:crypto'
import Booking from '../models/Booking.js'
import { Expert, Job } from './models.js'
import { requireAuth, requireRole, requireExpertWorkspaceRead } from '../middleware/auth.js'
import { encrypt, decrypt } from './security.js'
import { verifyToken } from '../services/tokens.js'
import { assert } from '../utils/validation.js'
import { transaction } from './transactions.js'
import { googleMeetEnabled, videoConfigured } from '../config/features.js'
// True when this expert's sessions get a Google Meet link. Everyone else meets in the built-in call.
export function hasMeetCalendar(profile) {
 if (!googleMeetEnabled()) return false
 try { return Boolean(profile?.googleCipher && decrypt(profile.googleCipher)?.calendarId) } catch { return false }
}

// An expert can take bookings once there is some way to hold the call.
export const canHoldCalls = profile => hasMeetCalendar(profile) || videoConfigured()

const router = Router()
const unavailable = 'Google Calendar is switched off for now. Sessions use the Garbhika video call.'
const cache = new Map()
const busyInFlight = new Map()
const refreshingCalendars = new Map()
const calendarScope = 'https://www.googleapis.com/auth/calendar.readonly'
const eventScope = 'https://www.googleapis.com/auth/calendar.events.owned'

async function token(body) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...body, client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET }),
  })
  const data = await response.json()
  assert(response.ok, 'Google Calendar authorization failed. Reconnect your calendar.', 502)
  return data
}

async function google(path, accessToken, { method = 'GET', body } = {}) {
  const response = await fetch(`https://www.googleapis.com/calendar/v3${path}`, {
    method,
    signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Bearer ' + accessToken, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return { ok: response.ok, status: response.status, data: response.status === 204 ? null : await response.json() }
}

async function expertCalendar(expertId) {
  const expert = await Expert.findOne({ user: expertId }).select('+googleCipher')
  return expert?.googleCipher ? {
    credentials: decrypt(expert.googleCipher),
    cipher: expert.googleCipher,
    expertId: expert.id,
  } : null
}

async function accessToken(connection) {
  const { credentials, cipher, expertId } = connection
  if (credentials.expiresAt >= Date.now() + 60000) return credentials.accessToken
  const key=String(expertId)+':'+cipher
  if(!refreshingCalendars.has(key)){
    const refresh=(async()=>{
      const data=await token({grant_type:'refresh_token',refresh_token:credentials.refreshToken})
      await Expert.updateOne({_id:expertId,googleCipher:cipher},{$set:{googleCipher:encrypt({...credentials,accessToken:data.access_token,expiresAt:Date.now()+data.expires_in*1000})}})
      return data.access_token
    })().finally(()=>refreshingCalendars.delete(key))
    refreshingCalendars.set(key,refresh)
  }
  return refreshingCalendars.get(key)
}

function protectedCalendar(expert) {
  return Booking.exists({
    $or: [
      { expert, 'meeting.revision': { $exists: true }, status: { $in: ['confirmed', 'in_progress','held'] }, endAt: { $gt: new Date() } },
      { retiredMeetings: { $elemMatch: { expert } } },
    ],
  })
}

router.get('/expert/google/status', requireAuth, requireExpertWorkspaceRead, async (req, res) => {
  const connection = await expertCalendar(req.user.id)
  res.json({ enabled: googleMeetEnabled(), connected: Boolean(connection), canCreateMeet: googleMeetEnabled() && Boolean(connection?.credentials.calendarId) })
})

router.get('/expert/google/connect', requireAuth, requireRole('expert'), async (req, res) => {
  assert(googleMeetEnabled(), unavailable, 503)
  assert(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_REDIRECT_URI,
    'Configure Google OAuth client and redirect URI.', 503)
  const state = jwt.sign({ sub: req.user.id, purpose: 'google-calendar', version: req.user.tokenVersion || 0 },
    process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '10m' })
  const query = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: process.env.GOOGLE_REDIRECT_URI,
    response_type: 'code',
    scope: `${calendarScope} ${eventScope}`,
    access_type: 'offline',
    prompt: 'consent',
    state,
  })
  res.json({ url: 'https://accounts.google.com/o/oauth2/v2/auth?' + query })
})

const calendarPage = query => (process.env.CLIENT_URL || 'http://localhost:5173').split(',')[0] + '/expert/calendar?calendar=' + query

// Google sends the expert's own browser here, so every outcome returns to the calendar page with a short reason code.
router.get('/expert/google/callback', (req, res) => {
  try {
    // Nothing is linked here: this request carries no sign-in, so anyone could have started it. The code
    // goes back to the website (after "#", which browsers never send to a server), and the signed-in
    // expert completes the link below.
    readState(req.query.state)
    because('denied', () => assert(typeof req.query.code === 'string' && !req.query.error, 'Calendar access was not granted.'))
    res.redirect(calendarPage('finish') + '#' + new URLSearchParams({ code: req.query.code, state: req.query.state }))
  } catch (error) {
    console.warn('Google Calendar connection failed:', error.message)
    res.redirect(calendarPage('error&reason=' + (req.query.error ? 'denied' : error.reason || 'failed')))
  }
})

router.post('/expert/google/complete', requireAuth, requireRole('expert'), async (req, res) => {
  assert(googleMeetEnabled(), unavailable, 503)
  try {
    await connectCalendar(req)
    res.json({ connected: true })
  } catch (error) {
    if (!error.reason) throw error
    console.warn('Google Calendar connection failed:', error.message)
    res.status(error.status || 400).json({ message: 'Google Calendar could not be connected.', reason: error.reason })
  }
})

const because = (reason, run) => {
  try { return run() } catch (error) { error.reason = reason; throw error }
}

function readState(value) {
  return because('expired', () => {
    let state
    try { state = verifyToken(value) } catch { assert(false, 'Calendar connection expired.', 401) }
    assert(state.purpose === 'google-calendar', 'Invalid OAuth state.', 401)
    return state
  })
}

async function connectCalendar(req) {
  const state = readState(req.body.state), user = req.user
  // Only the expert who pressed Connect can finish it, so a link sent to someone else cannot attach
  // their calendar to this account.
  because('expired', () => assert(state.sub === user.id && user.status === 'active' && (user.tokenVersion || 0) === state.version,
    'This calendar connection was started by a different sign-in.', 403))
  because('denied', () => assert(typeof req.body.code === 'string' && req.body.code.length <= 2048, 'Calendar access was not granted.'))
  const data = await token({ grant_type: 'authorization_code', code: req.body.code, redirect_uri: process.env.GOOGLE_REDIRECT_URI })
  assert(data.refresh_token, 'A refresh token is required. Reconnect and grant access.')
  const scopes = String(data.scope || '').split(' ')
  because('permissions', () => assert(scopes.includes(calendarScope) && scopes.includes(eventScope), 'Grant both requested Google Calendar permissions.', 403))
  const calendar = await google('/calendars/primary', data.access_token)
  because('meet', () => assert(calendar.ok && calendar.data.id && calendar.data.conferenceProperties?.allowedConferenceSolutionTypes?.includes('hangoutsMeet'),
    'Connect a primary Google Calendar that supports Google Meet.', 409))
  await transaction(async session => {
    await Expert.updateOne({user:user.id},{$inc:{lockVersion:1}},{session})
    const previous=await Expert.findOne({user:user.id}).select('+googleCipher').session(session)
    if(previous?.googleCipher && decrypt(previous.googleCipher)?.calendarId !== calendar.data.id && await protectedCalendar(user.id).session(session))
      throw Object.assign(new Error('Reconnect the same calendar while scheduled Garbhika sessions use it.'),{status:409,reason:'calendar'})
    await Expert.updateOne({ user: user.id }, { $set: { googleCipher: encrypt({
      calendarId: calendar.data.id, refreshToken: data.refresh_token, accessToken: data.access_token,
      expiresAt: Date.now() + data.expires_in * 1000,
    }) } },{session})
  })
  cache.clear()
  const revisions = await Booking.distinct('meeting.revision', {
    expert: user.id, status: 'confirmed', endAt: { $gt: new Date() }, 'meeting.noticePending': true,
  })
  await Job.updateMany({ key: { $in: revisions.map(revision => 'meet:' + revision) }, doneAt: null },
    { $min: { dueAt: new Date() } })
}

router.post('/expert/google/disconnect', requireAuth, requireRole('expert'), async (req, res) => {
  await transaction(async session => {
    await Expert.updateOne({user:req.user.id},{$inc:{lockVersion:1}},{session})
    assert(!await protectedCalendar(req.user.id).session(session), 'This calendar is still linked to scheduled Garbhika sessions.', 409)
    await Expert.updateOne({ user: req.user.id }, { $unset: { googleCipher: 1 } }, {session})
  })
  cache.clear()
  res.json({ ok: true })
})

export async function googleBusy(expertId, date) {
  if (!googleMeetEnabled()) return []
  const cacheKey = String(expertId) + ':' + date
  const previous = cache.get(cacheKey)
  if (previous && previous.expiresAt > Date.now()) return previous.items
  // Visitors who arrive together when the cached answer expires share one call to Google.
  if (!busyInFlight.has(cacheKey)) busyInFlight.set(cacheKey, readBusy(expertId, date, cacheKey).finally(() => busyInFlight.delete(cacheKey)))
  return busyInFlight.get(cacheKey)
}

async function readBusy(expertId, date, cacheKey) {
  const connection = await expertCalendar(expertId)
  // Without a connected calendar there is nothing to check: Garbhika's own availability applies.
  if (!connection?.credentials.calendarId) return []
  const from = new Date(date + 'T00:00:00+05:30')
  const to = new Date(+from + 86400000)
  const { ok, data } = await google('/freeBusy', await accessToken(connection), {
    method: 'POST', body: { timeMin: from.toISOString(), timeMax: to.toISOString(), items: [{ id: 'primary' }] },
  })
  assert(ok && !data.calendars?.primary?.errors, 'Could not verify Google Calendar availability. Retry or reconnect the calendar.', 503)
  const items = data.calendars?.primary?.busy || []
  cache.set(cacheKey, { expiresAt: Date.now() + 30000, items })
  if (cache.size > 500) cache.delete(cache.keys().next().value)
  return items
}

const eventPath = revision => '/calendars/primary/events/g' + revision
const conference = requestId => ({ createRequest: { requestId, conferenceSolutionKey: { type: 'hangoutsMeet' } } })
const quiet = '?conferenceDataVersion=1&sendUpdates=none'

export async function sessionMeetUrl(booking) {
  const connection = await expertCalendar(booking.expert)
  assert(connection?.credentials.calendarId, 'The expert needs to connect Google Calendar with Meet permissions.', 409)
  const access = await accessToken(connection)
  const revision = booking.meeting.revision
  const path = eventPath(revision)
  let event = await google(path, access)
  if (event.status === 404 || event.status === 410 || event.data?.status === 'cancelled') {
    event = await google('/calendars/primary/events' + quiet, access, {
      method: 'POST',
      body: {
        id: 'g' + revision,
        summary: 'Garbhika session',
        visibility: 'private',
        start: { dateTime: booking.startAt.toISOString(), timeZone: 'Asia/Kolkata' },
        end: { dateTime: booking.endAt.toISOString(), timeZone: 'Asia/Kolkata' },
        conferenceData: conference(revision),
      },
    })
    if (event.status === 409) event = await google(path, access)
    cache.clear()
  }
  assert(event.ok && event.data?.status !== 'cancelled', 'Google Calendar could not create the Garbhika appointment.', 502)
  if (event.data.conferenceData?.createRequest?.status?.statusCode === 'failure') {
    const retried = await google(path + quiet, access, { method: 'PATCH', body: { conferenceData: conference(randomUUID()) } })
    assert(retried.ok, 'Google could not retry creating the Meet link.', 502)
    event = retried
  }
  const url = event.data.conferenceData?.entryPoints?.find(entry => entry.entryPointType === 'video')?.uri || event.data.hangoutLink
  assert(/^https:\/\/meet\.google\.com\/[a-z-]+$/i.test(url || ''), 'Google Meet is still preparing the link.', 503)
  return url
}

export async function deleteSessionEvent(expert, revision) {
  const connection = await expertCalendar(expert)
  // A read-only or unconnected calendar could never have created this event.
  if (!connection?.credentials.calendarId) return
  const deleted = await google(eventPath(revision) + '?sendUpdates=none', await accessToken(connection), { method: 'DELETE' })
  assert(deleted.ok || [404, 410].includes(deleted.status), 'Google Calendar could not remove the Garbhika appointment.', 502)
  cache.clear()
}

export default router
