#!/usr/bin/env bash
# Prints the id of the newest unexpired artifact called $1 that a manual run of the
# "Testnet run" workflow in this repository saved (optionally only from run $2).
# workflow_dispatch needs write access, so a pull request cannot plant an artifact
# with the same name that these workflows would then pick up.
set -euo pipefail
name=$1
only_run=${2:-}
repo=${GITHUB_REPOSITORY:?}
trusted=$(gh api "repos/$repo/actions/workflows/testnet.yml/runs?event=workflow_dispatch&per_page=100" \
  --jq ".workflow_runs[] | select(.event == \"workflow_dispatch\" and .head_repository.full_name == \"$repo\") | .id")
for entry in $(gh api "repos/$repo/actions/artifacts?name=$name&per_page=100" \
  --jq '.artifacts[] | select(.expired | not) | "\(.id):\(.workflow_run.id)"'); do
  run=${entry#*:}
  [ -n "$only_run" ] && [ "$run" != "$only_run" ] && continue
  if grep -qx "$run" <<<"$trusted"; then
    echo "${entry%%:*}"
    exit 0
  fi
done
