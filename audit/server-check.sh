#!/usr/bin/env bash
# Read-only look at the Hostinger server for the deployment audit. It changes nothing and prints no passwords,
# keys or settings values (only setting NAMES and file permissions).
#
#   sudo bash server-check.sh > server-check.txt
#
# Read server-check.txt before sharing it: it lists open ports, software versions and file paths.
set -uo pipefail
ENV_FILE="${ENV_FILE:-/etc/garbhika/api.env}"
APP_DIR="${APP_DIR:-/var/www/garbhika}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/garbhika}"

section() { printf '\n== %s ==\n' "$1"; }
have() { command -v "$1" >/dev/null 2>&1; }
run() { if have "$1"; then "$@" 2>&1 | head -n 40; else echo "not installed: $1"; fi; }

section "System"
grep -E '^(PRETTY_NAME|VERSION_ID)=' /etc/os-release 2>/dev/null
uname -r
echo "cpus: $(nproc)"
free -h
df -h / /var 2>/dev/null
swapon --show 2>/dev/null || echo "no swap"
uptime

section "Versions"
run node --version
run nginx -v
run mongod --version
run redis-server --version
run certbot --version

section "Services"
for unit in garbhika-api nginx mongod redis-server fail2ban garbhika-backup.timer; do
  printf '%-24s active=%-10s enabled=%s\n' "$unit" "$(systemctl is-active "$unit" 2>/dev/null)" "$(systemctl is-enabled "$unit" 2>/dev/null)"
done
if have systemctl; then systemctl show garbhika-api -p User -p Restart -p NRestarts -p MemoryCurrent 2>/dev/null; fi

section "Open ports (only 22, 80 and 443 should listen on 0.0.0.0 or [::])"
run ss -tlnH

section "Firewall"
run ufw status verbose

section "SSH"
if have sshd; then sshd -T 2>/dev/null | grep -E '^(port|permitrootlogin|passwordauthentication|kbdinteractiveauthentication|pubkeyauthentication|maxauthtries) '; else echo "not installed: sshd"; fi

section "nginx"
if have nginx; then nginx -t 2>&1; nginx -T 2>/dev/null | grep -E '^\s*(server_name|listen|root|gzip |ssl_protocols|client_max_body_size)' | sort | uniq -c; else echo "not installed: nginx"; fi

section "Certificates"
if have certbot; then certbot certificates 2>/dev/null | grep -E 'Certificate Name|Domains|Expiry'; fi
systemctl list-timers --no-pager 2>/dev/null | grep -Ei 'certbot|snap.certbot|garbhika' || echo "no renewal or backup timer listed"

section "Settings file (names only, never values)"
if [[ -f "$ENV_FILE" ]]; then
  stat -c '%A %U:%G %n' "$ENV_FILE"
  echo "names set:"; grep -E '^[A-Za-z_][A-Za-z0-9_]*=.' "$ENV_FILE" | cut -d= -f1 | sort | tr '\n' ' '; echo
  echo "names present but empty:"; grep -E '^[A-Za-z_][A-Za-z0-9_]*=$' "$ENV_FILE" | cut -d= -f1 | sort | tr '\n' ' '; echo
  grep -qx 'NODE_ENV=production' "$ENV_FILE" && echo "NODE_ENV is production" || echo "WARNING: NODE_ENV is not production"
else
  echo "not found: $ENV_FILE (set ENV_FILE=/path if it lives elsewhere)"
fi
find "$APP_DIR" -maxdepth 3 -name '.env*' ! -name '.env.example' -exec stat -c '%A %U:%G %n' {} + 2>/dev/null

section "Database and cache exposure"
if [[ -f /etc/mongod.conf ]]; then grep -nE '^\s*(bindIp|authorization|replSetName)' /etc/mongod.conf || echo "mongod.conf: no bindIp/authorization/replSetName lines"; else echo "no /etc/mongod.conf (managed database?)"; fi
if [[ -f /etc/redis/redis.conf ]]; then
  grep -hE '^(bind|protected-mode|port|maxmemory|maxmemory-policy|appendonly)\b' /etc/redis/redis.conf /etc/redis/*garbhika*.conf 2>/dev/null
  grep -qhE '^(requirepass|user )' /etc/redis/redis.conf /etc/redis/*garbhika*.conf 2>/dev/null && echo "redis password or users: configured" || echo "WARNING: redis has no password line"
else echo "redis not installed"; fi

section "Process and resource limits"
ps -eo pid,user,rss,pcpu,comm --sort=-rss | head -n 8
ps -eo args | grep -E 'vite|nodemon|node --watch' | grep -v grep && echo "WARNING: a development server is running" || echo "no development server running"

section "Logs"
ls /etc/logrotate.d 2>/dev/null | tr '\n' ' '; echo
run journalctl --disk-usage
if have journalctl; then echo "errors from the API in the last 24h: $(journalctl -u garbhika-api --since '-24 h' -p err --no-pager -q 2>/dev/null | wc -l)"; fi

section "Backups"
if [[ -d "$BACKUP_DIR" ]]; then
  ls -lt "$BACKUP_DIR" | head -n 6
  echo "newest file age (hours): $(( ( $(date +%s) - $(find "$BACKUP_DIR" -type f -printf '%T@\n' 2>/dev/null | sort -n | tail -1 | cut -d. -f1 || date +%s) ) / 3600 ))"
else echo "no folder $BACKUP_DIR"; fi

section "Health (from the server itself)"
for path in /api/health /api/health/ready; do printf '%s -> ' "$path"; curl -s -m 10 -o - -w ' (%{http_code})\n' "http://127.0.0.1:${PORT:-5000}$path" || echo "no answer"; done

section "Updates waiting"
if have apt; then apt list --upgradable 2>/dev/null | grep -ci security | sed 's/^/security updates listed: /'; fi
[[ -f /var/run/reboot-required ]] && echo "WARNING: a reboot is pending" || echo "no reboot pending"
