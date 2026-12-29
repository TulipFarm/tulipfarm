#!/usr/bin/env bash
set -euo pipefail

repository="${GITHUB_REPOSITORY:-TulipFarm/tulipfarm}"
output="${GITHUB_OUTPUT:-/dev/stdout}"

passed() {
  gh api --paginate "repos/$repository/actions/workflows/$1/runs?branch=main&status=success&per_page=100&created=>=$(git log -1 --format=%cs origin/main~200)" \
    --jq '.workflow_runs[] | select(.event == "push" or .event == "workflow_dispatch") | .head_sha'
}

ci=$(passed ci.yml)
migrations=$(passed migrations.yml)
commit=""
while read -r candidate; do
  if grep -qx "$candidate" <<<"$ci" && grep -qx "$candidate" <<<"$migrations"; then
    commit=$candidate
    break
  fi
done < <(git rev-list --first-parent --max-count=200 origin/main)
if [[ -z "$commit" ]]; then
  echo "::error::None of the last 200 commits on main passed CI and Migrations."
  exit 1
fi

if git fetch --quiet origin self-host-releases 2>/dev/null; then
  released=$(git show FETCH_HEAD:latest.json | jq -er .commit)
  if git merge-base --is-ancestor "$commit" "$released"; then
    echo "::notice::Nothing new to release: $released is already published."
    exit 0
  fi
fi

day=$(date -u +%Y.%-m.%-d)
last=$(git ls-remote --tags origin "refs/tags/release/$day.*" | sed -n "s|.*refs/tags/release/$day\.\([0-9]*\)$|\1|p" | sort -n | tail -1)
version="$day.$((${last:-0} + 1))"
echo "::notice::Releasing $commit as $version"
{
  echo "version=$version"
  echo "commit=$commit"
} >>"$output"
