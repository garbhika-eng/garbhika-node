import jwt from 'jsonwebtoken'
import User from '../models/User.js'
import { verified } from '../services/verification.js'
import { hasAdminPermission, permissionForAdminRequest } from '../services/admin-permissions.js'
export async function resolveUser(req) {
  const value = req.headers.authorization || ''
  if (!value.startsWith('Bearer ')) return null
  let payload
  try {
    payload = jwt.verify(value.slice(7), process.env.JWT_SECRET)
  } catch {
    return null
  }
  if (payload.purpose !== 'access') return null
  const user = await User.findById(payload.sub)
  if (!user || payload.version !== (user.tokenVersion || 0)) return null
  if (['suspended','deleted'].includes(user.status)) return null
  if (['admin','superadmin','staff'].includes(user.role)) return user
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
