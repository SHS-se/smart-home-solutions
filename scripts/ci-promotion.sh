#!/usr/bin/env bash
# Only a successful push in this repository can supply promotion results.
# Missing evidence (including API outages) leaves the corresponding check enabled.
set -euo pipefail
[[ "$GITHUB_EVENT_NAME" == push && "$GITHUB_REF" == refs/heads/main ]] || exit 0

api="repos/$GITHUB_REPOSITORY/actions"
if ! run=$(gh api "$api/workflows/ci-deploy.yml/runs?branch=dev&event=push&head_sha=$GITHUB_SHA&status=success&per_page=10" |
  jq -er --arg sha "$GITHUB_SHA" --arg repo "$GITHUB_REPOSITORY" '
    first(.workflow_runs[] | select(
      .head_sha == $sha and .head_repository.full_name == $repo and
      .head_branch == "dev" and .event == "push" and
      .status == "completed" and .conclusion == "success"
    ) | .id | numbers)'); then
  echo "No verified dev run. Running all applicable checks."
  exit 0
fi

if ! passed=$(gh api "$api/runs/$run/jobs?filter=latest&per_page=100" |
  jq -r --arg sha "$GITHUB_SHA" --argjson run "$run" '
    [.jobs[] | select(.run_id == $run and .head_sha == $sha and
      .status == "completed" and .conclusion == "success") | .name] |
    (if index("Unit tests (1/2)") and index("Unit tests (2/2)") then "unit" else empty end),
    (if index("Rust planner & Wasm parity") then "rust" else empty end)'); then
  echo "Unable to verify dev jobs. Running all applicable checks."
  exit 0
fi

for check in $passed; do
  echo "Reusing $check for $GITHUB_SHA from https://github.com/$GITHUB_REPOSITORY/actions/runs/$run"
  echo "${check}_run=$run" >> "$GITHUB_OUTPUT"
done
