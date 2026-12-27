# redblack-server

Express + Socket.IO game server. The root page (`/`) publicly displays the
latest machine telemetry pushed by `scripts/telemetry.py`.

## Telemetry authentication

`POST /machine-data` is authenticated: it overwrites the single displayed
state, so unauthenticated requests are rejected (401), and if the server
has no secret configured it rejects everything (503, fail-closed).

The client signs each request with HMAC-SHA256 over
`<timestamp>.<nonce>\n` + raw body. The secret is never sent. The server
checks the signature (constant-time), that the timestamp is within 5
minutes, and that the nonce has not been seen before (replay protection).

### Setup (do this before deploying)

1. Generate a secret (once, keep it private):

   ```sh
   openssl rand -hex 32
   ```

2. Set it on the server: Render dashboard → this service → Environment →
   add `TELEMETRY_SECRET` with that value. (Never commit it; `.env` is
   gitignored.)

3. Set the same value wherever the client runs:

   ```sh
   export TELEMETRY_SECRET='...'   # or in your systemd/cron unit
   python3 scripts/telemetry.py
   ```

   The client exits without sending if the secret is missing/short.

`GET /` remains public for viewing — only writes are protected.
