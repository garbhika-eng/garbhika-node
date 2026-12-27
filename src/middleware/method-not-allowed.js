// An address that exists, asked for with a method it does not have, answers 405 and names the ones it has.
// The admin list address takes only these names, so anything else there is "not found", not "wrong method".
const LISTS = 'users|bookings|inquiries|subscribers|community|audit'
const pattern = path => new RegExp('^' + path.replace(/\/$/, '').replace(/\./g, '\\.')
  .split(':resource').map(part => part.replace(/:\w+/g, '[^/]+')).join(`(?:${LISTS})`) + '/?$', 'i')

export function methodNotAllowed(mounts, extra = []) {
  const table = [
    ...extra,
    ...mounts.flatMap(([prefix, routers]) => routers.flatMap(router => router.stack.filter(layer => layer.route)
      .flatMap(layer => [].concat(layer.route.path).map(path => [prefix + path, Object.keys(layer.route.methods)])))),
  ].map(([path, methods]) => ({ pattern: pattern(path), methods }))

  return (req, res, next) => {
    const allowed = [...new Set(table.filter(route => route.pattern.test(req.path)).flatMap(route => route.methods))].map(method => method.toUpperCase())
    if (!allowed.length || allowed.includes(req.method) || (req.method === 'HEAD' && allowed.includes('GET'))) return next()
    res.setHeader('Allow', allowed.join(', '))
    res.status(405).json({ message: 'That action is not available at this address.', requestId: req.id })
  }
}
