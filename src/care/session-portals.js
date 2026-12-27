export function portalForRole(role) {
 return ['admin','superadmin','staff'].includes(role)?'admin':role==='expert'?'expert':'mother'
}
export function portalForRequest(req) {
 const origin=req.get('origin')
 let host=''
 try {host=new URL(origin).hostname} catch {}
 if(host==='admin.garbhika.com')return 'admin'
 if(host==='expert.garbhika.com')return 'expert'
 const portal=req.get('x-garbhika-portal')
 return ['mother','expert','admin'].includes(portal)?portal:'mother'
}
// COOKIE_SAMESITE=none is required when the frontend and API live on different sites (it forces Secure).
const sameSite=()=>{const v=String(process.env.COOKIE_SAMESITE||'lax').toLowerCase();return ['lax','strict','none'].includes(v)?v:'lax'}
export const cookieOptions=()=>`Path=/api/auth; HttpOnly; SameSite=${sameSite()[0].toUpperCase()+sameSite().slice(1)}; ${process.env.NODE_ENV==='production'||sameSite()==='none'?'Secure; ':''}`
export const refreshCookieName=portal=>'garbhika_refresh_'+portal
export function readRefreshCookie(req,portal=portalForRequest(req)) {
 const prefix=refreshCookieName(portal)+'='
 const raw=(req.headers.cookie||'').split(';').map(v=>v.trim()).find(v=>v.startsWith(prefix))?.slice(prefix.length)
 return /^[a-f0-9]{80}$/.test(raw||'')?raw:null
}
