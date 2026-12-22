#!/usr/bin/env bash
set -euo pipefail

# Spec 05 worktree bootstrap (idempotent).
# Creates/validates spec-05-main and sibling worktrees for parallel agent lanes.

BASE_BRANCH="spec-05-main"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PARENT_DIR="$(cd "$ROOT_DIR/.." && pwd)"

WT_DATA="$PARENT_DIR/wt-data-schemas"
WT_INGEST="$PARENT_DIR/wt-ingest-gltf"
WT_CORE="$PARENT_DIR/wt-core-engine"

BR_DATA="spec-05/data-schemas"
BR_INGEST="spec-05/ingest-gltf"
BR_CORE="spec-05/core-engine"

require_clean() {
  if [[ -n "$(git -C "$ROOT_DIR" status --porcelain)" ]]; then
    echo "ERROR: $ROOT_DIR is not clean. Commit/stash first." >&2
    git -C "$ROOT_DIR" status --short >&2
    exit 1
  fi
}

ensure_main_branch() {
  if git -C "$ROOT_DIR" rev-parse --verify "$BASE_BRANCH" >/dev/null 2>&1; then
    echo "Base branch exists: $BASE_BRANCH"
  else
    local head
    head="$(git -C "$ROOT_DIR" rev-parse --short HEAD)"
    git -C "$ROOT_DIR" branch "$BASE_BRANCH" HEAD
    echo "Created base branch $BASE_BRANCH from HEAD ($head)"
  fi
}

ensure_worktree() {
  local path="$1"
  local branch="$2"

  if [[ -e "$path" && ! -e "$path/.git" ]]; then
    echo "ERROR: $path exists but is not a git worktree." >&2
    exit 1
  fi

  if [[ -e "$path/.git" ]]; then
    local current
    current="$(git -C "$path" branch --show-current || true)"
    if [[ "$current" != "$branch" ]]; then
      echo "ERROR: $path exists but is on branch '$current' (expected '$branch')." >&2
      exit 1
    fi
    echo "Worktree exists: $path ($branch)"
    return
  fi

  if git -C "$ROOT_DIR" rev-parse --verify "$branch" >/dev/null 2>&1; then
    git -C "$ROOT_DIR" worktree add "$path" "$branch"
    echo "Created worktree $path using existing branch $branch"
  else
    git -C "$ROOT_DIR" worktree add -b "$branch" "$path" "$BASE_BRANCH"
    echo "Created worktree $path with new branch $branch from $BASE_BRANCH"
  fi
}

print_commands() {
  cat <<EOF

Spec 05 worktrees ready.

Copy/paste launch commands:
  # OpenCode (spec05-data) - data/migrations/docs only
  cd "$WT_DATA" && opencode --agent spec05-data

  # Oh My Pi (omp) - ingest src/scripts/tests lane
  cd "$WT_INGEST" && omp

  # Claude - core-engine/wasm-engine/frontend prototypes lane
  cd "$WT_CORE" && claude

  # Antigravity /swarm integration (after merges into spec-05-main)
  cd "$ROOT_DIR" && git checkout "$BASE_BRANCH"
  # then run Antigravity /swarm in this repo per .agents/rules/* ownership

Merge order (strict):
  1. $BR_DATA -> $BASE_BRANCH
  2. $BR_INGEST -> $BASE_BRANCH
  3. $BR_CORE -> $BASE_BRANCH
  4. Verify on $BASE_BRANCH
  5. Antigravity /swarm integration on $BASE_BRANCH (Phase 3)

Notes:
  - Never commit directly to main.
  - Keep edits inside each agent's ownership boundary.
  - Re-run this script safely; it is idempotent.
EOF
}

main() {
  cd "$ROOT_DIR"
  git rev-parse --is-inside-work-tree >/dev/null
  require_clean
  ensure_main_branch
  ensure_worktree "$WT_DATA" "$BR_DATA"
  ensure_worktree "$WT_INGEST" "$BR_INGEST"
  ensure_worktree "$WT_CORE" "$BR_CORE"
  echo
  git -C "$ROOT_DIR" worktree list
  print_commands
}

main "$@"
