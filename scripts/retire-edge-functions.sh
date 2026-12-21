#!/usr/bin/env bash
# Delete every function listed in supabase/retired-functions.txt that is still
# deployed to PROJECT_REF. Safe to run on every deploy: absent names are skipped.
set -euo pipefail
PROJECT_REF="${1:?Usage: retire-edge-functions.sh PROJECT_REF}"
cd "$(dirname "$0")/.."

mapfile -t RETIRED < <(sed -e 's/#.*//' -e 's/[[:space:]]//g' supabase/retired-functions.txt | grep -v '^$')
if [ ${#RETIRED[@]} -eq 0 ]; then
  echo "No retired functions listed."
  exit 0
fi

DEPLOYED="$(supabase functions list --project-ref "$PROJECT_REF" --output json |
  python3 -c 'import json, sys; print("\n".join(f["name"] for f in json.load(sys.stdin)))')"

for name in "${RETIRED[@]}"; do
  if [ -d "supabase/functions/$name" ]; then
    echo "::error::$name is listed as retired but supabase/functions/$name exists"
    exit 1
  fi
  if grep -qxF "$name" <<<"$DEPLOYED"; then
    echo "Deleting retired function $name from $PROJECT_REF"
    supabase functions delete "$name" --project-ref "$PROJECT_REF" --yes
  else
    echo "Already absent: $name"
  fi
done
