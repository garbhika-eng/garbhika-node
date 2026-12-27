// Which accounts need a second sign-in step.
export const PRIVILEGED_ROLES = ['admin', 'superadmin', 'staff']
export const isPrivileged = user => PRIVILEGED_ROLES.includes(user?.role)

// ADMIN_MFA=required|optional. Required by default in production.
export function mfaRequiredByPolicy() {
  const setting = String(process.env.ADMIN_MFA || '').toLowerCase()
  if (setting === 'required') return true
  if (setting === 'optional') return false
  return process.env.NODE_ENV === 'production'
}

// Anyone who has turned it on is always asked. Administrators and staff can also be required to have it.
export const needsSecondFactor = user => Boolean(user?.mfaEnabled) || (isPrivileged(user) && mfaRequiredByPolicy())
