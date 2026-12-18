#!/bin/sh
# Rejects commits attributed to the repository owner under any address other
# than the GitHub noreply identity. Other contributors and bots keep their own
# addresses.
#
# Usage: check-commit-identity.sh [BASE HEAD]
# With no arguments: every commit HEAD adds over origin/main (mirrors commitlint).
set -eu

expected="116342837+teobouancheau@users.noreply.github.com"

if [ "$#" -ge 2 ]; then
  base="$1"
  head="$2"
else
  head="$(git rev-parse HEAD)"
  if ! git rev-parse --verify --quiet origin/main >/dev/null; then
    echo "origin/main is not known here, so the commits to push cannot be told apart." >&2
    echo "Run 'git fetch origin' and push again." >&2
    exit 1
  fi
  base="$(git merge-base origin/main HEAD)"
fi

# A push to a brand new branch reports an all-zero base.
case "$base" in
  '' | 0000000000000000000000000000000000000000)
    if git rev-parse --verify --quiet origin/main >/dev/null; then
      base="$(git merge-base origin/main "$head")"
    else
      base="$head"
    fi
    ;;
esac

if [ "$base" = "$head" ]; then
  exit 0
fi

status=0
for commit in $(git rev-list "$base..$head"); do
  author_name="$(git show -s --format='%an' "$commit")"
  author_email="$(git show -s --format='%ae' "$commit")"
  committer_name="$(git show -s --format='%cn' "$commit")"
  committer_email="$(git show -s --format='%ce' "$commit")"
  short="$(git rev-parse --short "$commit")"

  author_lower="$(printf '%s' "$author_name" | tr '[:upper:]' '[:lower:]')"
  committer_lower="$(printf '%s' "$committer_name" | tr '[:upper:]' '[:lower:]')"
  author_owner=0
  committer_owner=0

  case "$author_lower" in *"teo bouancheau"*) author_owner=1 ;; esac
  case "$author_email" in *"teobouancheau"*) author_owner=1 ;; esac
  case "$committer_lower" in *"teo bouancheau"*) committer_owner=1 ;; esac
  case "$committer_email" in *"teobouancheau"*) committer_owner=1 ;; esac

  if [ "$author_owner" = 1 ] && [ "$author_email" != "$expected" ]; then
    echo "$short is authored by $author_name <$author_email>, not the GitHub noreply identity." >&2
    echo "Set user.email to $expected (or 'git commit --amend --reset-author')." >&2
    status=1
  fi

  # GitHub itself is the committer for web/merge edits; that one is allowed.
  if [ "$committer_owner" = 1 ] &&
    [ "$committer_email" != "$expected" ] &&
    [ "$committer_email" != "noreply@github.com" ]; then
    echo "$short is committed by $committer_name <$committer_email>, not the GitHub noreply identity." >&2
    status=1
  fi
done

exit "$status"
