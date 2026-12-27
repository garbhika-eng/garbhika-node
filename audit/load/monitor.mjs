// Preloaded into the API during a load run: writes event-loop delay, memory and CPU every 5 seconds.
import { appendFileSync } from 'node:fs'
import { monitorEventLoopDelay } from 'node:perf_hooks'
const delay = monitorEventLoopDelay({ resolution: 10 }); delay.enable()
let cpu = process.cpuUsage(), at = Date.now()
setInterval(() => {
  const used = process.cpuUsage(cpu), now = Date.now()
  appendFileSync(process.env.LOAD_MONITOR || 'monitor.jsonl', JSON.stringify({ t: now, loopP50: delay.percentile(50) / 1e6, loopP99: delay.percentile(99) / 1e6, loopMax: delay.max / 1e6, rssMb: process.memoryUsage.rss() / 1048576, cpuPct: (used.user + used.system) / 10 / (now - at) }) + '\n')
  delay.reset(); cpu = process.cpuUsage(); at = now
}, 5000).unref()
