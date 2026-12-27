# Load tests

Run these only against an isolated copy. Never against the live server.

1. Start a MongoDB replica set and (optionally) Redis, and point the API at a database called `garbhika_load`.
2. `node audit/load/seed.mjs` then `node audit/load/tokens.mjs` (tokens last 15 minutes).
3. Start the API with the same secrets, preloading the monitor: `node --import ./audit/load/monitor.mjs --import ./audit/load/stub-providers.mjs src/server.js`
   (the second preload stands in for Google Calendar, so no outside service is called).
4. `k6 run -e BASE=http://localhost:5000 -e PROFILE=load audit/load/mixed.js`
   Profiles: smoke, baseline, load, stress, spike, soak.
5. `k6 run -e BASE=... audit/load/booking-race.js` (many users, one slot) and `audit/load/login.js` (sign-in cost).

Rate limits must be raised for a load run (all test users come from one address):
set `RATE_LIMIT_PUBLIC`, `RATE_LIMIT_READ`, `RATE_LIMIT_WRITE`, ... to for example `1000000/60`.
