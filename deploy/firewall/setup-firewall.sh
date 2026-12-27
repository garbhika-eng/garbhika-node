#!/usr/bin/env bash
# Allows SSH and the website only. Read it first. Have the Hostinger browser console open.
#   sudo CONFIRM=yes SSH_PORT=22 bash setup-firewall.sh
set -euo pipefail
SSH_PORT="${SSH_PORT:-22}"
[[ "${CONFIRM:-}" == yes ]] || { echo "Nothing changed. Run again with CONFIRM=yes once you have a second way in." >&2; exit 1; }
sshd -T 2>/dev/null | grep -qx "port $SSH_PORT" || { echo "sshd is not listening on port $SSH_PORT. Nothing changed." >&2; exit 1; }
ufw default deny incoming
ufw default allow outgoing
ufw limit "$SSH_PORT/tcp"
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable
ufw status verbose
