import { resolveUser } from '../middleware/auth.js'
import { Thread } from './models.js'
import User from '../models/User.js'
import mongoose from 'mongoose'
let io
export const emitUser=(user,event,data)=>io?.to('user:'+String(user)).emit(event,data)
// Ends every live connection of an account: called on sign-out, password change, suspension and access changes.
export const disconnectUser=user=>{io?.in('user:'+String(user)).disconnectSockets(true)}

const EVENTS_PER_10S=30, SOCKETS_PER_USER=8, REVALIDATE_MS=60000
async function stillAllowed(data) {
 const current=await User.findById(data.id).select('status tokenVersion role')
 return Boolean(current)&&!['suspended','deleted'].includes(current.status)&&(current.tokenVersion||0)===data.version&&current.role===data.role
}
export async function attachRealtime(server,{revalidateMs=REVALIDATE_MS}={}) {
 const {Server}=await import('socket.io')
 const origins=(process.env.CLIENT_URL||'http://localhost:5173').split(',').map(x=>x.trim())
 io=new Server(server,{cors:{origin:origins,credentials:true},maxHttpBufferSize:20000,connectTimeout:10000,
  // Browsers always send Origin on WebSocket upgrades; CORS alone does not cover them.
  allowRequest:(req,callback)=>callback(null,!req.headers.origin||origins.includes(req.headers.origin))})
 io.use(async(socket,next)=>{try{const user=await resolveUser({headers:{authorization:'Bearer '+String(socket.handshake.auth?.token||'')}});if(!user||user.status==='pending')return next(new Error('Sign in with an active account.'));
  if((await io.in('user:'+user.id).fetchSockets()).length>=SOCKETS_PER_USER)return next(new Error('Too many open connections.'))
  socket.data.user={id:user.id,role:user.role,version:user.tokenVersion||0};next()}catch{next(new Error('Session unavailable.'))}})
 io.on('connection',socket=>{
  const user=socket.data.user;socket.join('user:'+user.id)
  let windowStart=Date.now(),count=0
  socket.use((_packet,next)=>{if(Date.now()-windowStart>10000){windowStart=Date.now();count=0}if(++count>EVENTS_PER_10S){socket.disconnect(true);return}next()})
  // Quiet sockets are checked too, so a revoked account stops receiving notifications.
  const timer=setInterval(async()=>{try{if(!await stillAllowed(user))socket.disconnect(true)}catch{/* Try again on the next tick. */}},revalidateMs)
  timer.unref?.()
  socket.on('disconnect',()=>clearInterval(timer))
  // Revalidate every client event so role/status/token revocation takes effect on open sockets.
  let lastTyping=0
  socket.on('typing',async payload=>{
   try{if(Date.now()-lastTyping<1200)return;lastTyping=Date.now();const current=await User.findById(user.id).select('status tokenVersion');if(!current||['suspended','deleted'].includes(current.status)||user.role==='expert'&&current.status!=='active'||(current.tokenVersion||0)!==user.version){socket.disconnect();return}
    if(!mongoose.isValidObjectId(payload?.thread))return
    const t=await Thread.findById(payload.thread);if(!t||+t.closesAt<Date.now()||![String(t.mother),String(t.expert)].includes(user.id))return
    const recipient=String(t.mother)===user.id?t.expert:t.mother;emitUser(recipient,'typing',{thread:t.id,user:user.id,active:payload.active===true})
   }catch{/* Invalid thread events are ignored. */}
  })
 })
 return io
}
