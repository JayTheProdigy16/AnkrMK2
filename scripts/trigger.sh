#!/bin/sh
# Ask Ankr to do something from a script, cron job or alert hook.
#   scripts/trigger.sh "check why nginx on server1 restarted" [chat-name] [always|problems]
# The run happens in the chat named chat-name (default "Inbox", under Scheduled in the sidebar),
# and its result is notified like a scheduled job's. Needs the node running (ANKR_URL, default local).
set -eu
PROMPT=${1:?usage: trigger.sh "prompt" [chat-name] [always|problems]}
NAME=${2:-Inbox}
NOTIFY=${3:-always}
case $NOTIFY in always|problems) ;; *) echo "notify must be always or problems, not $NOTIFY" >&2; exit 2 ;; esac
CONF=${ANKR_CONFIG:-${ANKR_HOME:-$HOME/ankr}/node.json}
TOKEN=${ANKR_TRIGGER_TOKEN:-$(tr -d '\n ' < "$CONF" | sed -n 's/.*"triggers":{[^}]*"token":"\([^"]*\)".*/\1/p')}
[ -n "$TOKEN" ] || { echo "no trigger token: start Ankr once (it writes triggers.token to $CONF)" >&2; exit 1; }
# JSON string body: backslashes and quotes escaped, tabs as \t, newlines as \n, other control characters dropped.
TAB=$(printf '\t')
esc() { printf '%s' "$1" | tr -d '\000-\010\013-\037' | sed "s/\\\\/\\\\\\\\/g; s/\"/\\\\\"/g; s/$TAB/\\\\t/g" | awk 'BEGIN{ORS="\\n"} {print}' | sed 's/\\n$//'; }
curl -fsS -X POST "${ANKR_URL:-http://127.0.0.1:7420}/api/trigger" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "{\"prompt\":\"$(esc "$PROMPT")\",\"name\":\"$(esc "$NAME")\",\"notify\":\"$NOTIFY\"}"
echo
