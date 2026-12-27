#!/usr/bin/env bash
# Real-process checks: start-up validation, health, database outage, graceful shutdown, backup and restore.
# Runs a throwaway database on this machine; it never touches your real one.
#   bash audit/ops-check.sh        (needs mongod, mongodump, mongorestore, gpg and curl on PATH)
set -u
W=$(mktemp -d); API="$(cd "$(dirname "$0")/.." && pwd)"
for tool in mongod mongodump mongorestore gpg curl node; do command -v "$tool" >/dev/null || { echo "$tool is not installed."; exit 1; }; done
say(){ printf '%s\n' "$*"; }
mongod --dbpath "$W" --port 27044 --bind_ip 127.0.0.1 --replSet rs0 --fork --logpath "$W/mongod.log" >/dev/null || { say "mongod failed"; exit 1; }
cd "$API" || exit 1
node -e "const m=require('mongoose');(async()=>{await m.connect('mongodb://127.0.0.1:27044/admin?directConnection=true');await m.connection.db.admin().command({replSetInitiate:{_id:'rs0',members:[{_id:0,host:'127.0.0.1:27044'}]}});for(;;){const h=await m.connection.db.admin().command({hello:1});if(h.isWritablePrimary)break;await new Promise(r=>setTimeout(r,500))}await m.disconnect()})()"
URI='mongodb://127.0.0.1:27044/garbhika_ops?replicaSet=rs0'
KEY=$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")
run_env=(env -i PATH="$PATH" HOME="$W" MONGODB_URI="$URI" JWT_SECRET="$KEY" HEALTH_DATA_KEY="$KEY" PORT=5099 CLIENT_URL=http://localhost:5173 ADMIN_USERNAME=opsadmin ADMIN_EMAIL=ops@example.test ADMIN_PASSWORD=Harbor-Lantern-Quietly-4821)

say "--- start-up validation"
(cd "$W" && env -i PATH="$PATH" HOME="$W" timeout 30 node "$API/src/server.js" >"$W/v1.log" 2>&1); say "no settings: exit $? :: $(grep -o 'Missing required[^"]*' "$W/v1.log" | head -1)"
(cd "$W" && "${run_env[@]}" NODE_ENV=production timeout 30 node "$API/src/server.js" >"$W/v2.log" 2>&1); say "production without email/HTTPS: exit $? :: $(grep -oE 'Production requires[^"]*' "$W/v2.log" | head -1)"
(cd "$W" && "${run_env[@]}" RATE_LIMIT_AUTH=abc timeout 30 node "$API/src/server.js" >"$W/v3.log" 2>&1); say "mistyped limit: exit $? :: $(grep -oE 'RATE_LIMIT_AUTH[^"]*' "$W/v3.log" | head -1)"

say "--- running server"
(cd "$W" && exec "${run_env[@]}" node "$API/src/server.js" >"$W/run.log" 2>&1) & PID=$!
for _ in $(seq 1 60); do curl -sf --noproxy '*' http://127.0.0.1:5099/api/health >/dev/null && break; sleep 0.5; done
for p in /api/health /api/health/ready; do say "$p -> $(curl -s --noproxy '*' -o /dev/null -w '%{http_code}' http://127.0.0.1:5099$p)"; done
grep -iE "error|warn" "$W/run.log" | head -5
say "--- database stopped"
mongod --dbpath "$W" --shutdown >/dev/null
sleep 3
for p in /api/health /api/health/ready /api/experts; do say "$p -> $(curl -s --noproxy '*' -m 30 -o /dev/null -w '%{http_code} in %{time_total}s' http://127.0.0.1:5099$p)"; done
mongod --dbpath "$W" --port 27044 --bind_ip 127.0.0.1 --replSet rs0 --fork --logpath "$W/mongod.log" >/dev/null
for _ in $(seq 1 60); do c=$(curl -s --noproxy '*' -m 10 -o /dev/null -w '%{http_code}' http://127.0.0.1:5099/api/experts); [ "$c" = 200 ] && break; sleep 1; done
say "database back: /api/experts -> $c (same process, no restart)"
say "--- graceful shutdown"
s=$(date +%s.%N); kill -TERM $PID; wait $PID; rc=$?; e=$(date +%s.%N)
say "SIGTERM: exit $rc after $(echo "$e - $s" | bc)s :: $(grep -o 'SIGTERM received[^"]*' "$W/run.log" | head -1)"

say "--- backup and restore"
node -e "const m=require('$API/node_modules/mongoose');(async()=>{await m.connect('$URI');const db=m.connection.db;for(const [c,n] of [['users',120],['experts',15],['bookings',300],['journals',500],['auditlogs',80]])await db.collection(c).insertMany(Array.from({length:n},(_,i)=>({email:c+i+'@example.test',slotKey:c+i,user:c+i,mother:c+i,date:'d'+i,googleSubject:c+i,adminUsername:c+i,note:'row '+i})));await m.disconnect()})()"
export BACKUP_PASSPHRASE_FILE="$W/pass"; head -c 48 /dev/urandom | base64 >"$W/pass"; chmod 600 "$W/pass"
export GNUPGHOME="$W/gpg"; mkdir -m 700 "$GNUPGHOME"
count(){ node -e "const m=require('$API/node_modules/mongoose');(async()=>{await m.connect('mongodb://127.0.0.1:27044/$1?replicaSet=rs0');const names=(await m.connection.db.listCollections().toArray()).map(c=>c.name).sort();let out=[],total=0;for(const n of names){const c=await m.connection.db.collection(n).countDocuments();total+=c;out.push(n+':'+c+':'+(await m.connection.db.collection(n).indexes()).length)}console.log(names.length+' collections, '+total+' documents | '+out.join(' '));await m.disconnect()})()"; }
MONGODB_URI="$URI" bash scripts/backup.sh "$W/backups" >"$W/backup.log" 2>&1; say "backup.sh exit $?: $(ls "$W/backups" | tr '\n' ' ')"
BEFORE=$(count garbhika_ops); say "source:   ${BEFORE%%|*}"
FILE=$(ls "$W"/backups/*.gpg | head -1)
say "file starts as plain gzip? $(head -c2 "$FILE" | od -An -tx1 | tr -d ' ' | grep -qx 1f8b && echo YES-not-encrypted || echo no, encrypted)"
RESTORE_URI='mongodb://127.0.0.1:27044/?replicaSet=rs0' bash scripts/restore.sh "$FILE" --into garbhika_rehearsal >"$W/restore.log" 2>&1; say "restore.sh exit $?"; tail -3 "$W/restore.log"
AFTER=$(count garbhika_rehearsal); say "restored: ${AFTER%%|*}"
[ "${BEFORE#*|}" = "${AFTER#*|}" ] && say "documents and indexes per collection: identical" || { say "DIFFERENT"; say "$BEFORE"; say "$AFTER"; }
say "--- data migration (run twice on old-style records)"
MURI='mongodb://127.0.0.1:27044/garbhika_migrate?replicaSet=rs0'
mcount(){ node -e "const m=require('$API/node_modules/mongoose');(async()=>{await m.connect('$MURI');const u=m.connection.db.collection('users');if('$1'==='seed')await u.insertMany(Array.from({length:25},(_,i)=>({name:'Old '+i,email:'old'+i+'@example.test',role:'user'})));console.log('accounts '+await u.countDocuments()+', old role '+await u.countDocuments({role:'user'})+', without status '+await u.countDocuments({status:{\$exists:false}}));await m.disconnect()})()"; }
say "before: $(mcount seed)"
(cd "$W" && env -i PATH="$PATH" HOME="$W" MONGODB_URI="$MURI" node "$API/scripts/care-migrate.mjs" 2>&1 | tail -1)
(cd "$W" && env -i PATH="$PATH" HOME="$W" MONGODB_URI="$MURI" node "$API/scripts/care-migrate.mjs" 2>&1 | tail -1)
say "after two runs: $(mcount check)"
mongod --dbpath "$W" --shutdown >/dev/null
rm -rf "$W"
