// Every route the API serves, read from the routers themselves. Add a new router to `mounts` below.
import authRoutes from '../../src/routes/auth.routes.js'
import mfaRoutes from '../../src/routes/mfa.routes.js'
import adminRoutes from '../../src/routes/admin.routes.js'
import customerRoutes from '../../src/routes/customer.routes.js'
import publicRoutes from '../../src/routes/public.routes.js'
import contentRoutes from '../../src/routes/content.routes.js'
import articleRoutes from '../../src/content/routes.js'
import careRoutes from '../../src/care/routes.js'
import enhancementRoutes from '../../src/care/enhancements.js'
import featureV2Routes from '../../src/care/feature-v2.js'
import onboardingRoutes from '../../src/care/onboarding.js'
import documentRoutes from '../../src/care/documents.js'
import groupRoutes from '../../src/care/groups.js'
import receiptRoutes from '../../src/care/receipts.js'
import channelRoutes from '../../src/care/channels.js'
import googleRoutes from '../../src/care/google.js'
import expertPhotoRoutes from '../../src/care/expert-photo.js'
const mounts = [
  ['/api/auth', [authRoutes, mfaRoutes]],
  ['/api', [expertPhotoRoutes, articleRoutes, documentRoutes, groupRoutes, receiptRoutes, channelRoutes, googleRoutes, onboardingRoutes, featureV2Routes, enhancementRoutes, careRoutes, publicRoutes, contentRoutes]],
  ['/api/me', [customerRoutes]],
  ['/api/admin', [adminRoutes]],
]
export const routes = mounts.flatMap(([prefix, routers]) => routers.flatMap(router => router.stack.filter(layer => layer.route)
  .flatMap(layer => Object.keys(layer.route.methods).map(method => ({ method, mount: prefix, path: (prefix + layer.route.path).replace(/\/$/, ''), guards: layer.route.stack.map(s => s.name) })))))
