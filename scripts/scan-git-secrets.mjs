// Looks through the WHOLE git history (every branch, tag and stash) for .env files and secret keys.
// Usage:  node scripts/scan-git-secrets.mjs            (from inside the repository)
//         node scripts/scan-git-secrets.mjs C:\path\to\repository
// Secret values are never printed in full. Exit code 1 means something was found.
import { spawn, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'

const repo = process.argv[2] || '.'
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
try { git('rev-parse', '--git-dir') } catch { console.error(`Not a git repository: ${repo}`); process.exit(2) }

const RULES = [
  ['Private key', /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY(?: BLOCK)?-----/],
  ['Database address with password', /mongodb(?:\+srv)?:\/\/[^\s:/"'<>]+:[^\s@"'<>]+@/i],
  ['Razorpay key', /\brzp_(?:live|test)_[A-Za-z0-9]{10,}/],
  ['Brevo key', /\bxkeysib-[A-Za-z0-9-]{30,}/],
  ['Brevo SMTP key', /\bxsmtpsib-[A-Za-z0-9-]{30,}/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Google client secret', /\bGOCSPX-[0-9A-Za-z_-]{20,}/],
  ['GitHub token', /\b(?:ghp|gho|ghs|github_pat)_[0-9A-Za-z_]{30,}/],
  ['OpenAI or Anthropic key', /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{30,}/],
]
const NAMED = /\b(JWT_SECRET|HEALTH_DATA_KEY|RAZORPAY_KEY_SECRET|RAZORPAY_WEBHOOK_SECRET|BREVO_API_KEY|SMTP_PASS(?:WORD)?|GOOGLE_CLIENT_SECRET|DAILY_API_KEY|DAILY_WEBHOOK_SECRET|WHATSAPP_ACCESS_TOKEN|VAPID_PRIVATE_KEY|ADMIN_PASSWORD(?:_HASH)?|AWS_SECRET_ACCESS_KEY|REDIS_URL)\b["']?\s*[:=]\s*(["'`]?)([^\s"'`,;]{8,})/
const PLACEHOLDER = /^(?:your|<|\$|\{|process\.|import\.|env\.|secrets\.|vars\.|example|change|replace|dummy|xxx|\*)|your[_-]|example\.com|^redis:\/\/(?:localhost|127\.)/i
const isEnvFile = path => /(^|\/)\.env(\.[^/]*)?$/.test(path) && !/\.(example|sample|template)$/.test(path)
const redact = value => value.slice(0, 4) + '…(' + value.length + ' characters)'

const findings = new Map()
const add = (rule, commit, path, shown) => {
  const key = rule + '|' + path + '|' + shown
  const test = /(^|\/)(test|tests|integration)\//.test(path) ? ' [test file: check it is a made-up value]' : ''
  if (!findings.has(key)) findings.set(key, { rule, path, shown: shown + test, commits: new Set() })
  findings.get(key).commits.add(commit)
}

const log = spawn('git', ['-C', repo, '-c', 'core.quotePath=false', 'log', '--all', '--diff-merges=first-parent', '--no-renames', '--no-color', '--no-textconv', '--no-ext-diff', '-p', '-U0', '--format=commit %h %ad', '--date=short'], { stdio: ['ignore', 'pipe', 'inherit'] })
let commit = '', path = '', commits = 0
for await (const line of createInterface({ input: log.stdout, crlfDelay: Infinity })) {
  if (line.startsWith('commit ')) { commit = line.slice(7); commits++; continue }
  if (line.startsWith('diff --git ')) {
    path = line.slice(line.lastIndexOf(' b/') + 3)
    if (isEnvFile(path)) add('.env file committed', commit, path, 'the whole file')
    continue
  }
  if (!line.startsWith('+') || line.startsWith('+++')) continue
  const text = line.slice(1, 4000)
  for (const [rule, pattern] of RULES) {
    const match = text.match(pattern)
    if (match) add(rule, commit, path, redact(match[0]))
  }
  const named = text.match(NAMED)
  // In program code only a quoted text counts as a value; in settings files anything does.
  if (named && !PLACEHOLDER.test(named[3]) && (named[2] || !/\.(m?js|cjs|jsx|tsx?|md)$/.test(path)))
    add(named[1], commit, path, redact(named[3]))
}
const code = await new Promise(resolve => log.exitCode === null ? log.on('close', resolve) : resolve(log.exitCode))
if (code !== 0) { console.error('git log failed; nothing can be concluded.'); process.exit(2) }

const shallow = git('rev-parse', '--is-shallow-repository').trim() === 'true'
if (shallow) console.log('WARNING: this is a shallow clone, so older history is missing. Run "git fetch --unshallow" and scan again.')
console.log(`Scanned ${commits} commits.`)
if (!findings.size) {
  console.log(shallow ? 'Nothing found in the history that is present.' : 'PASS: no .env files or secret keys found in the history.')
  process.exit(shallow ? 2 : 0)
}
console.log(`FAIL: ${findings.size} finding(s).\n`)
for (const f of findings.values()) console.log(`- ${f.rule} in ${f.path}: ${f.shown}\n    commit(s): ${[...f.commits].slice(-5).join(', ')}`)
console.log('\nIf a value is real, change it at the provider first. Deleting it from git does not make it secret again.')
process.exit(1)
