import { tickJobs } from './jobs.js'

// Background work driven by a Redis queue. The work itself is recorded in the database and each item is
// claimed there before it runs, so if Redis stops delivering, this process safely carries on by itself.
const EVERY = 30000
const SILENT_AFTER = 3 * EVERY

export async function startRedisWorker(){
 const [{Queue,Worker},RedisModule]=await Promise.all([import('bullmq'),import('ioredis')])
 const Redis=RedisModule.default,connection=new Redis(process.env.REDIS_URL,{maxRetriesPerRequest:null})
 let reported=false
 connection.on('error',e=>{if(!reported){reported=true;console.error('Care queue: Redis is not reachable:',e.message)}})
 connection.on('ready',()=>{reported=false})
 let busy=false,lastTick=Date.now()
 const tick=async()=>{
  if(busy)return
  busy=true
  try{await tickJobs()}finally{busy=false;lastTick=Date.now()}
 }
 const fallback=setInterval(()=>{if(Date.now()-lastTick>=SILENT_AFTER)tick().catch(e=>console.error('Care worker:',e.message))},EVERY)
 fallback.unref()

 const queue=new Queue('garbhika-care',{connection})
 const worker=new Worker('garbhika-care',tick,{connection,concurrency:1})
 queue.on('error',()=>{})
 worker.on('error',e=>{if(!reported)console.error('Care queue:',e.message)})
 // Not awaited: these commands wait until Redis answers, and the API must start even while it does not.
 const schedule=async()=>{
  // The queue belongs to this app alone. Schedules left by earlier releases (BullMQ 5 repeat jobs) keep
  // firing beside the new one unless they are removed.
  for(const old of await queue.getJobSchedulers())if(old.key!=='care-tick')await queue.removeJobScheduler(old.key)
  // One schedule, named so restarts update it in place instead of adding another.
  await queue.upsertJobScheduler('care-tick',{every:EVERY},{name:'tick',data:{},opts:{removeOnComplete:50,removeOnFail:100}})
 }
 schedule().catch(e=>console.error('Care queue:',e.message))
 return ()=>{
  clearInterval(fallback)
  // With Redis away a polite close would wait for ever; the database keeps unfinished work either way.
  if(connection.status!=='ready')return connection.disconnect()
  worker.close().finally(()=>queue.close()).finally(()=>connection.quit())
 }
}
