// Google sign-in and Google Meet are switched on and off by the administrator (Admin > Settings).
// Keep them off until the Google app (brand) is published. GOOGLE_ENABLED only sets where both
// start before anyone has used the switches.
let chosen = {}
const startsOn = () => String(process.env.GOOGLE_ENABLED || '').trim().toLowerCase() === 'true'

export const googleSignInEnabled = () => chosen.signIn ?? startsOn()
export const googleMeetEnabled = () => chosen.meet ?? startsOn()
export const useGoogleChoices = value => { chosen = value || {} }

// Which server settings each one needs before it can work.
export const googleSignInConfigured = () => Boolean(process.env.GOOGLE_SIGN_IN_CLIENT_ID?.trim())
export const googleMeetConfigured = () => Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_REDIRECT_URI)

// The built-in video call (Daily), used for every session that does not have a Google Meet link.
export const videoConfigured = () => Boolean(process.env.DAILY_API_KEY)

export const googleStatus = () => ({
  signIn: { on: googleSignInEnabled(), configured: googleSignInConfigured() },
  meet: { on: googleMeetEnabled(), configured: googleMeetConfigured() },
  videoConfigured: videoConfigured(),
})
