import User from '../models/User.js'
import { verified } from '../services/verification.js'
import { hasAdminPermission, permissionForAdminRequest } from '../services/admin-permissions.js'
import { verifyToken, ACCESS_CLAIMS } from '../services/tokens.js'
import { isPrivileged, needsSecondFactor } from '../services/mfa-policy.js'
import { securityEvent } from '../services/security-log.js'
export async function resolveUser(req) {
  const value = req.headers.authorization || ''
  if (!value.startsWith('Bearer ')) return null
  let payload
  try {
    payload = verifyToken(value.slice(7), ACCESS_CLAIMS)
  } catch (error) {
    // Expiry is routine; anything else means the token was altered or forged.
    if (error.name !== 'TokenExpiredError') securityEvent(req.ip ? req : null, 'token.rejected', { result: 'denied', details: { reason: error.message } })
    return null
  }
  if (payload.purpose !== 'access') return null
  const user = await User.findById(payload.sub)
  if (!user || payload.version !== (user.tokenVersion || 0)) return null
  if (['suspended','deleted'].includes(user.status)) return null
  if (needsSecondFactor(user) && payload.mfa !== true) return null
  req.auth = payload
  if (isPrivileged(user)) return user
  if (user.role==='expert' && user.status==='pending') return user
  return verified(user) ? user : null
}
export async function optionalAuth(req, res, next) {
  try {
    req.user = await resolveUser(req)
    if (req.headers.authorization && !req.user)
      return res.status(401).json({ message: 'Invalid or expired session.' })
    next()
  } catch (error) {
    next(error)
  }
}
export async function requireAuth(req, res, next) {
  try {
    req.user = await resolveUser(req)
    if (!req.user)
      return res
        .status(401)
        .json({ message: 'Authentication required or session expired.' })
    next()
  } catch (error) {
    next(error)
  }
}
export function requireAdmin(req, res, next) {
  if (!['admin','superadmin','staff'].includes(req.user?.role))
    return res.status(403).json({ message: 'Administrator access required.' })
  next()
}

export const requireRole=(...roles)=>(req,res,next)=>{
 if(!(roles.includes(req.user?.role)||(roles.includes('mother')&&req.user?.role==='user')))return res.status(403).json({message:'This role cannot access this resource.'})
 if(req.user?.role==='expert'&&req.user.status!=='active'&&!req.path.startsWith('/expert/profile'))return res.status(403).json({message:'Your expert profile must be verified before you can open this workspace.'})
 next()
}

export const isReadOnlyExpert = user => user?.role === 'expert' && user.status !== 'active'

// Used only on ownership-scoped workspace read endpoints.
export function requireExpertWorkspaceRead(req, res, next) {
  if (req.user?.role !== 'expert' || !['GET','HEAD'].includes(req.method)) {
    return res.status(403).json({ message: 'Expert access required.' })
  }
  next()
}

export function requireWritableWorkspace(req, res, next) {
  if (isReadOnlyExpert(req.user)) {
    return res.status(403).json({ message: 'You can make changes once your expert profile is verified.' })
  }
  next()
}

// Admins and superadmins keep their existing access. Delegated staff must match an explicit server-side permission.
export function requireAdminAccess(req, res, next) {
  if (['admin','superadmin'].includes(req.user?.role)) return next()
  if (req.user?.role !== 'staff' || req.user.status !== 'active')
    return res.status(403).json({ message: 'Administrator access is not available for this account.' })
  const permission = permissionForAdminRequest(req.method, req.path, req.params?.resource)
  if (permission && hasAdminPermission(req.user.adminPermissions, permission)) return next()
  return res.status(403).json({ message: 'Your staff account does not have access to this action.' })
}

// Money, access and policy changes need a sign-in from the last few minutes, not just a live session.
const reauthSeconds = () => Math.max(1, Number(process.env.REAUTH_MAX_AGE_MINUTES) || 15) * 60
export function assertRecentAuth(req) {
  const at = req.auth?.at ?? req.auth?.iat
  if (at && Date.now() / 1000 - at <= reauthSeconds()) return
  const message = 'Please confirm it’s you to continue.'
  throw Object.assign(new Error(message), { status: 403, userMessage: message, code: 'reauth_required', method: req.user.mfaEnabled ? 'code' : 'password' })
}
export function requireRecentAuth(req, _res, next) {
  assertRecentAuth(req)
  next()
}
