import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual, createHmac } from 'node:crypto'
import jwt from 'jsonwebtoken'
import { Refresh } from './models.js'
import { assert } from '../utils/validation.js'
import { sessionUser } from './mother-profile.js'
import User from '../models/User.js'
import { verified } from '../services/verification.js'
import { portalForRole,portalForRequest,refreshCookieName,readRefreshCookie,cookieOptions } from './session-portals.js'
import { ACCESS_CLAIMS } from '../services/tokens.js'
import { needsSecondFactor } from '../services/mfa-policy.js'
import { securityEvent, securityAlert } from '../services/security-log.js'
function key() {
  const k = process.env.HEALTH_DATA_KEY
  if (process.env.NODE_ENV === 'production') assert(/^[a-fA-F0-9]{64}$/.test(k || ''), 'Set HEALTH_DATA_KEY to 64 hex characters.',503)
  return k && /^[a-fA-F0-9]{64}$/.test(k) ? Buffer.from(k,'hex') : createHash('sha256').update(process.env.JWT_SECRET || 'development-only').digest()
}
export function encrypt(value) {
  const iv=randomBytes(12), cipher=createCipheriv('aes-256-gcm',key(),iv)
  const data=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()])
  return [iv,cipher.getAuthTag(),data].map(x=>x.toString('base64')).join('.')
}
// While HEALTH_DATA_KEY_PREVIOUS is set, values written with the old key can still be read (see rotate-health-key.js).
function open(iv,tag,data) {
  const attempt=useKey=>{const cipher=createDecipheriv('aes-256-gcm',useKey,iv,{authTagLength:16});cipher.setAuthTag(tag);return Buffer.concat([cipher.update(data),cipher.final()])}
  try{return attempt(key())}catch(error){
    const previous=process.env.HEALTH_DATA_KEY_PREVIOUS
    if(!/^[a-fA-F0-9]{64}$/.test(previous||''))throw error
    return attempt(Buffer.from(previous,'hex'))
  }
}
export function decrypt(value, fallback = null) {
  if (!value) return fallback
  if (typeof value!=='string'||value.split('.').length!==3) throw Object.assign(new Error('Stored data could not be read.'),{status:500})
  const [iv,tag,data]=value.split('.').map(x=>Buffer.from(x,'base64'))
  return JSON.parse(open(iv,tag,data).toString('utf8'))
}
export const hash = value => createHash('sha256').update(value).digest('hex')
export function validSignature(body, signature, secret) {
  if (!secret || typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)) return false
  return timingSafeEqual(createHmac('sha256',secret).update(body).digest(),Buffer.from(signature,'hex'))
}
// Administrators get short sessions; customers and experts stay signed in while they keep using the site.
const minutes=(name,fallback)=>Math.max(5,Number(process.env[name])||fallback)*60000
function sessionLifetime(portal) {
  return portal==='admin'
    ? {idle:minutes('ADMIN_IDLE_MINUTES',60),absolute:minutes('ADMIN_SESSION_HOURS',12)*60}
    : {idle:30*86400000,absolute:90*86400000}
}
// A token that was already exchanged is tolerated this long (two tabs renewing together) before it counts as theft.
const REUSE_GRACE=30000

export function signAccessToken(user,{sid,at=Date.now(),mfa=false}={}) {
  return jwt.sign({sub:user.id,purpose:'access',version:user.tokenVersion||0,sid,at:Math.floor(at/1000),mfa},
    process.env.JWT_SECRET,{algorithm:'HS256',expiresIn:'15m',...ACCESS_CLAIMS})
}
function mfaChallenge(user) {
  return {mfaRequired:true,mfaMode:user.mfaEnabled?'verify':'enroll',
    challenge:jwt.sign({sub:user.id,purpose:'mfa',version:user.tokenVersion||0},process.env.JWT_SECRET,{algorithm:'HS256',expiresIn:'10m'})}
}
// Every sign-in and renewal goes through here, so the second factor cannot be skipped by using another route.
export async function issueSession(user,res,{mfa=false,family=randomUUID(),authAt=Date.now(),startedAt=Date.now()}={}) {
  if(!mfa&&needsSecondFactor(user))return mfaChallenge(user)
  const account=await sessionUser(user)
  const portal=portalForRole(user.role)
  const {idle,absolute}=sessionLifetime(portal)
  const lifetime=Math.min(idle,startedAt+absolute-Date.now())
  assert(lifetime>0,'Session expired. Sign in again.',401)
  const token=randomBytes(40).toString('hex')
  await Refresh.create({hash:hash(token),user:user.id,version:user.tokenVersion||0,portal,family,mfa,authAt:new Date(authAt),startedAt:new Date(startedAt),expiresAt:new Date(Date.now()+lifetime)})
  res.setHeader('Set-Cookie',`${refreshCookieName(portal)}=${token}; ${cookieOptions()}Max-Age=${Math.floor(lifetime/1000)}`)
  return {token:signAccessToken(user,{sid:family,at:authAt,mfa}),user:account}
}
export async function rotateSession(req,res) {
  const portal=portalForRequest(req),raw=readRefreshCookie(req,portal)
  assert(raw,'Sign in to continue.',401)
  const expected=req.get('x-garbhika-session-user')
  assert(!expected||/^[a-f0-9]{24}$/i.test(expected),'Session expired. Sign in again.',401)
  const old=await Refresh.findOneAndUpdate({hash:hash(raw),portal,rotatedAt:null,expiresAt:{$gt:new Date()},...(expected?{user:expected}:{})},{$set:{rotatedAt:new Date()}})
  if(!old){
    const used=await Refresh.findOne({hash:hash(raw),portal,rotatedAt:{$ne:null}})
    if(used&&Date.now()-used.rotatedAt>REUSE_GRACE){
      // Someone is replaying an old token: either this browser or a thief holds a copy, so end the whole session.
      await Refresh.deleteMany({family:used.family})
      securityEvent(req,'session.refresh_reuse',{result:'blocked',target:used.user})
      securityAlert('refresh token reuse','A used sign-in renewal token was presented again, so that session was ended.')
    }
    assert(false,'Session expired. Sign in again.',401)
  }
  const user=await User.findById(old.user)
  assert(user && portalForRole(user.role)===portal && user.status!=='suspended' && user.status!=='deleted' && (user.tokenVersion||0)===old.version,'Session expired.',401)
  assert(['admin','superadmin','staff'].includes(user.role)||user.role==='expert'&&user.status==='pending'||verified(user),'Verify your email to continue.',401)
  assert(old.mfa||!needsSecondFactor(user),'Sign in again with your authenticator app.',401)
  // Sessions created before this change have no start time; their record's creation time stands in for it.
  const created=+old._id.getTimestamp()
  return issueSession(user,res,{mfa:Boolean(old.mfa),family:old.family||randomUUID(),authAt:+(old.authAt||created),startedAt:+(old.startedAt||created)})
}
export function clearCookie(res,portal) {res.setHeader('Set-Cookie',`${refreshCookieName(portal)}=; ${cookieOptions()}Max-Age=0`)}

export function encryptBuffer(buffer){const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',key(),iv),data=Buffer.concat([c.update(buffer),c.final()]);return Buffer.concat([iv,c.getAuthTag(),data])}
export function decryptBuffer(value){const b=Buffer.from(value);return open(b.subarray(0,12),b.subarray(12,28),b.subarray(28))}
