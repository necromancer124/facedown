#!/usr/bin/env bash
# Puts the plugin, built from a release, on the `plugin` branch as one normal
# commit ("plugin: v1.2.3") on top of the previous one. Never force-pushes.
# The release workflow runs this after npm publish; run it by hand only to
# repair the branch.
#
#   scripts/update-plugin-branch.sh v1.2.3 [checkout-to-build-from]
#
# The checkout defaults to this one, which must be at that release tag.
set -euo pipefail

tag="${1:?usage: update-plugin-branch.sh vX.Y.Z [checkout]}"
repo="$(cd "$(dirname "$0")/.." && pwd)"
src="${2:-$repo}"
work="$(mktemp -d)"
cleanup() { git -C "$repo" worktree remove --force "$work" 2>/dev/null || rm -rf "$work"; }
trap cleanup EXIT

version="$(node -p 'require(require("path").resolve(process.argv[1])).version' "$src/package.json")"
[ "v$version" = "$tag" ] || { echo "update-plugin-branch: $src is $version, not $tag" >&2; exit 1; }

if git -C "$repo" ls-remote --exit-code --heads origin plugin >/dev/null; then
  git -C "$repo" fetch --quiet origin plugin
  git -C "$repo" worktree add --quiet --detach "$work" FETCH_HEAD
else
  # First time: the branch starts with no history of its own.
  rmdir "$work"
  git -C "$repo" worktree add --quiet --orphan -b "plugin-build-$$" "$work"
fi

node "$repo/scripts/build-plugin.mjs" --src "$src" --out "$work" --check

cd "$work"
git add -A
if git diff --cached --quiet; then
  echo "update-plugin-branch: the plugin branch already has $tag"
  exit 0
fi
git commit --quiet -m "plugin: $tag" -m "Built from $tag by scripts/build-plugin.mjs: only the files the Claude Code plugin needs."
# PLUGIN_PUSH_URL lets CI push with its job token (a git worktree may not see
# the credentials actions/checkout stored); otherwise origin is used.
git push --quiet "${PLUGIN_PUSH_URL:-origin}" HEAD:refs/heads/plugin
echo "update-plugin-branch: plugin branch is now $tag ($(git rev-parse --short HEAD))"
