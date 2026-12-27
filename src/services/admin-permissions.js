export const ADMIN_PERMISSION_OPTIONS = Object.freeze({
  'overview.read': 'View dashboard overview',
  'experts.read': 'View expert applications',
  'experts.review': 'Review expert credentials and applications',
  'bookings.read': 'View bookings',
  'bookings.manage': 'Create, cancel, or reassign bookings',
  'users.read': 'View customer accounts',
  'users.manage': 'Suspend or reactivate customer accounts',
  'payments.read': 'View payment records',
  'payments.refund': 'Process refunds',
  'inquiries.read': 'View inquiries',
  'inquiries.manage': 'Update inquiry status',
  'moderation.read': 'View reported content',
  'moderation.manage': 'Moderate reported content',
  'groups.read': 'View group sessions',
  'groups.manage': 'Review group sessions',
  'payouts.read': 'View payout records',
  'audit.read': 'View audit history',
  'settings.read': 'View operational settings',
  'content.read': 'View blogs, glossary and knowledge base',
  'content.manage': 'Write and publish blogs, glossary and knowledge base',
})

export const ADMIN_PERMISSION_KEYS = Object.freeze(Object.keys(ADMIN_PERMISSION_OPTIONS))
const known = new Set(ADMIN_PERMISSION_KEYS)

export function validAdminPermissions(input) {
  return Array.isArray(input) && input.every(value => typeof value === 'string' && known.has(value))
}

// A management grant includes the read view needed to carry out that work.
const impliedPermissions = Object.freeze({
  'experts.review': ['experts.read'],
  'bookings.manage': ['bookings.read'],
  'users.manage': ['users.read'],
  'payments.refund': ['payments.read'],
  'inquiries.manage': ['inquiries.read'],
  'moderation.manage': ['moderation.read'],
  'groups.manage': ['groups.read'],
  'content.manage': ['content.read'],
})

export function hasAdminPermission(grants, permission) {
  if(permission==='bookings.customer_lookup') return hasAdminPermission(grants,'bookings.manage') || hasAdminPermission(grants,'users.read')
  return Array.isArray(grants) && (grants.includes(permission) ||
    Object.entries(impliedPermissions).some(([grant, includes]) => grants.includes(grant) && includes.includes(permission)))
}

// Paths here are relative to the router mount, because Express exposes req.path
// without the /api prefix. Unknown paths intentionally deny delegated staff.
export function permissionForAdminRequest(method, path) {
  const verb = String(method || '').toUpperCase()
  // Express matches routes ignoring letter case and a trailing slash, so permissions must do the same.
  const route = String(path || '').split('?')[0].toLowerCase().replace(/\/+$/, '') || '/'
  // Care APIs are mounted at /api and keep their /admin/care prefix in req.path.
  const careRoute = route.startsWith('/admin/care/') ? route.slice('/admin'.length) : route

  if (route === '/staff' || route.startsWith('/staff/')) return null
  if (route === '/stats' || careRoute === '/care/overview') return 'overview.read'

  if (careRoute === '/care/experts') return 'experts.read'
  if (/^\/admin\/experts\/[^/]+\/photo\/?$/.test(route)) return verb === 'GET' || verb === 'HEAD' ? 'experts.read' : 'experts.review'
  if (/^\/admin\/experts\/[^/]+\/(?:verification|documents|settings)(?:\/|$)/.test(route)) return 'experts.review'
  if (/^\/experts\/[^/]+\/(?:verification|documents)(?:\/|$)/.test(route)) return 'experts.review'

  if (/^\/care\/content(?:\/|$)/.test(careRoute)) return verb === 'GET' || verb === 'HEAD' ? 'content.read' : 'content.manage'

  if(careRoute==='/care/customers' && ['GET','HEAD'].includes(verb)) return 'bookings.customer_lookup'
  if (/^\/care\/(?:customers|users)(?:\/|$)/.test(careRoute) || route === '/users' || /^\/users\/[^/]+$/.test(route))
    return verb === 'GET' || verb === 'HEAD' ? 'users.read' : 'users.manage'
  if (/^\/(?:admin\/)?users\/[^/]+\/status$/.test(route)) return 'users.manage'
  if (route === '/admin/users' || /^\/admin\/users\/[^/]+$/.test(route))
    return verb === 'GET' || verb === 'HEAD' ? 'users.read' : 'users.manage'

  if (/refund/.test(route)) {
    return verb === 'GET' || verb === 'HEAD' ? 'payments.read' : 'payments.refund'
  }
  if (/^\/care\/payments(?:\/|$)/.test(careRoute)) return 'payments.read'

  if (/^\/care\/bookings(?:\/|$)/.test(careRoute))
    return verb === 'GET' || verb === 'HEAD' ? 'bookings.read' : 'bookings.manage'
  if (/^\/admin\/bookings(?:\/|$)/.test(route)) return 'bookings.manage'

  if (/^\/care\/inquiries(?:\/|$)/.test(careRoute))
    return verb === 'GET' || verb === 'HEAD' ? 'inquiries.read' : 'inquiries.manage'

  if (/^\/care\/moderation(?:\/|$)/.test(careRoute) || /^\/admin\/reported-messages(?:\/|$)/.test(route) ||
      /^\/admin\/reviews(?:\/|$)/.test(route) || /^\/admin\/care\/community-reports(?:\/|$)/.test(route) ||
      /^\/admin\/community\/posts(?:\/|$)/.test(route))
    return verb === 'GET' || verb === 'HEAD' ? 'moderation.read' : 'moderation.manage'

  if (/^\/care\/groups(?:\/|$)/.test(careRoute))
    return verb === 'GET' || verb === 'HEAD' ? 'groups.read' : 'groups.manage'
  if (/^\/care\/payouts(?:\/|$)/.test(careRoute) || /^\/admin\/payouts\/[^/]+\/mark-paid$/.test(route)) return 'payouts.read'
  if (careRoute === '/care/audit' || careRoute.startsWith('/care/audit/') || route === '/audit' || route.startsWith('/audit/')) return 'audit.read'
  if (/^\/care\/settings(?:\/|$)/.test(careRoute)) return verb === 'GET' || verb === 'HEAD' ? 'settings.read' : 'settings.manage'
  if (/^\/care\/templates(?:\/|$)/.test(careRoute)) return verb === 'GET' || verb === 'HEAD' ? 'settings.read' : 'settings.manage'

  const legacyResource = route.match(/^\/([^/]+)(?:\/|$)/)?.[1]
  const legacyPermissions = {
    users: 'users.read', bookings: 'bookings.read', inquiries: 'inquiries.read',
    subscribers: 'inquiries.read', community: 'moderation.read', audit: 'audit.read',
  }
  return legacyPermissions[legacyResource] || null
}
