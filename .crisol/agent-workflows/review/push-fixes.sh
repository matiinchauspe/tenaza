#!/usr/bin/env bash
# The lease is the sha the review started from, so a push a human made during the run always wins.
set -euo pipefail

out="${OUT_DIR:-${RUNNER_TEMP:?OUT_DIR or RUNNER_TEMP must be set}}"
if [ ! -s "$out/green-prefix.txt" ]; then
  echo "The review kept no fix; nothing to push."
  exit 0
fi
tip=$(cat "$out/green-prefix.txt")
if [ "$tip" = "$HEAD_SHA" ]; then
  echo "The review made no fix; nothing to push."
  exit 0
fi

auth=$(printf 'x-access-token:%s' "$GH_TOKEN" | base64 | tr -d '\n')
echo "::add-mask::$auth"
remote="${REMOTE_URL:-https://github.com/$GH_REPO.git}"
if ! errors=$(git -c core.hooksPath=/dev/null -c "http.https://github.com/.extraheader=AUTHORIZATION: basic $auth" \
    push --force-with-lease="refs/heads/$BRANCH:$HEAD_SHA" "$remote" "$tip:refs/heads/$BRANCH" 2>&1); then
  echo "$errors" >&2
  # Only a failed lease is the human's push; an auth or network failure must not say so.
  if grep -q "stale info" <<<"$errors"; then
    printf '%s\n' "Branch advanced during review run" > "$out/failure_reason.txt"
  else
    printf '%s\n' "the push failed: $(tail -n 1 <<<"$errors")" > "$out/failure_reason.txt"
  fi
  exit 1
fi
