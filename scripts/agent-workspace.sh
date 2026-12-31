#!/usr/bin/env bash

# ONE WORKING TREE PER AGENT. Never share a checkout.
#
# THE PROBLEM THIS SOLVES
# Several agents were operating in the same clone at once. A working tree has
# exactly one HEAD, one index and one set of uncommitted files, so when agent B
# runs `git checkout -b`, agent A's in-progress edits either travel onto B's
# branch or get stashed out from under it. Neither agent is told. The evidence
# was sitting in this repo: eight abandoned stashes and six `backup/*` branches,
# each one somebody's work being saved from somebody else's checkout.
#
# Branch protection cannot help here. This damage happens before anything is
# pushed, and the Antigravity `git reset --hard origin/main` loop then destroys
# whatever is still uncommitted at that moment.
#
# A git worktree gives each agent its own directory, HEAD, index and branch,
# sharing one object store. Agents become physically unable to disturb one
# another.
#
# USAGE
#   eval "$(bash scripts/agent-workspace.sh claude fix/leaderboard-rpc)"
#   # -> creates/reuses a worktree and cd's you into it
#
# Or just read the path it prints:
#   bash scripts/agent-workspace.sh claude fix/leaderboard-rpc --print-path
set -euo pipefail

AGENT="${1:-}"
SLUG="${2:-}"
MODE="${3:-}"

if [ -z "$AGENT" ] || [ -z "$SLUG" ]; then
  echo "usage: agent-workspace.sh <agent-name> <branch-slug> [--print-path]" >&2
  echo "   eg: agent-workspace.sh claude fix/leaderboard-rpc" >&2
  exit 2
fi

# Resolve the main clone regardless of which worktree we were invoked from.
ROOT=$(git rev-parse --path-format=absolute --git-common-dir)
# A CLONE THAT SAYS IT IS BARE (2026-11-07). A git child that inherited a
# hook's GIT_DIR ran `git init` and wrote core.bare=true into this clone's
# shared config; every worktree, including the one this would make, then fails
# with "must be run in a work tree". Refuse with the repair, never paper over
# it (scripts/guard-bare-flip.sh holds the cause and the same check).
case "$ROOT" in
  */.git)
    if [ "$(git config --file "$ROOT/config" --get core.bare 2>/dev/null)" = true ]; then
      echo "REFUSED: ${ROOT%/.git} has a working tree but its config says core.bare=true, which breaks every worktree." >&2
      echo "  Restore it, then run this again:  git config --file \"$ROOT/config\" core.bare false" >&2
      echo "  Cause and history: scripts/guard-bare-flip.sh" >&2
      exit 1
    fi
    ;;
esac
ROOT=${ROOT%/.git}
REPO=$(basename "$ROOT")

# ── THE COPY ON DISK IS NOT NECESSARILY THE ESTATE'S (2026-09-11) ───────────
#
# This script is invoked from the MAIN CLONE, and the main clone's working tree
# is not kept current by anything. On 2026-09-11 the Club Arena clone was 624
# commits behind origin/main with 408 staged entries left over from an
# abandoned index, and two separate things followed from it in one morning:
#
#   1. `./scripts/agent-workspace.sh` was 100644 there and refused to run,
#      while origin/main has had it 100755 all along.
#   2. The copy that DID run was the pre-2026-09-10 provisioner, which judges
#      node_modules against the MAIN CLONE's lockfile instead of the tree's -
#      the exact bug fixed in #4205 and synced to the Hub in #1735. Every tree
#      claimed from that clone would have come up short again.
#
# The worktree itself was never at risk: it is cut from origin/main a few lines
# below. The risk is entirely that the LOGIC doing the cutting is old, and an
# agent has no way to tell - the script prints a confident banner either way.
#
# So: fetch, compare this file against origin/main's, and if they differ, hand
# over to main's copy. The guard variable is what stops that being a loop, and
# it is set on the exec so a nested invocation inherits it.
#
# Deliberately NOT a warning. An agent reading a warning has to decide whether
# a 624-commit-old provisioner matters, with no information to decide it with.
git -C "$ROOT" fetch origin main --quiet 2>/dev/null || true
if [ -z "${AGENT_WORKSPACE_REEXEC:-}" ] && [ -r "$0" ]; then
  _MAIN_COPY=$(git -C "$ROOT" show origin/main:scripts/agent-workspace.sh 2>/dev/null || true)
  if [ -n "$_MAIN_COPY" ] && [ "$_MAIN_COPY" != "$(cat "$0")" ]; then
    # An older provisioner would reinstate the Mac copies/installs that the
    # user prohibited. Never hand this machine back to that implementation.
    if [ "$(uname -s)" = Darwin ] && [[ "$_MAIN_COPY" != *'# MAC_DEPENDENCIES_CI_ONLY_V1'* ]]; then
      echo "# origin/main has the older Mac dependency provisioner; refusing that handover" >&2
      echo "# use git worktree add directly; dependency installation belongs in CI" >&2
      exit 1
    fi
    _MAIN_SCRIPT=$(mktemp "${TMPDIR:-/tmp}/agent-workspace.XXXXXX")
    printf '%s\n' "$_MAIN_COPY" > "$_MAIN_SCRIPT"
    echo "# this copy of agent-workspace.sh differs from origin/main - running main's copy instead" >&2
    echo "#   (the clone at $ROOT is $(git -C "$ROOT" rev-list --count HEAD..origin/main 2>/dev/null || echo '?') commit(s) behind)" >&2
    AGENT_WORKSPACE_REEXEC=1 exec bash "$_MAIN_SCRIPT" "$@"
  fi
fi

# ── WORKTREES LIVE ON THE EXTERNAL SSD (2026-09-29) ────────────────────────
#
# AGENTS.md has said for weeks that agent worktrees belong on
# /Volumes/SmarterWork/agent-work. This script said otherwise, and this script
# is what agents actually run: its default put every tree it made under
# $HOME/Documents/.agent-trees. On 2026-09-29 the Mac carried 659 registered
# worktrees, 490 of them on the boot disk, which reached 100% of its container
# with 116 MiB left. Nothing announced itself as "disk full": npm ci died with
# ENOSPC inside a pre-push gate, vitest failed on temp files, and a merge
# resolved into a tree that could not be written. Agents spent hours on it.
#
# So the default follows the law: the SSD when it is mounted and writable, the
# old path only as a fallback for a machine that has no SSD attached, and
# AGENT_WORKTREE_ROOT still overrides both.
#
# A ROOT IS WRITABLE WHEN A FILE CAN BE MADE IN IT, NOT WHEN `-w` SAYS SO
# (2026-11-21). /Volumes/SmarterWork/agent-work became root-owned and
# read-only; SSD2 (extreme-capacity) is the preferred external work volume
# under the November 9, 2026 owner storage direction, ahead of the SSD root and
# shared-capacity. The old selection fell through to the boot disk (forbidden
# while the SSD is mounted) and died later with a bare "Permission denied", so
# every agent had to discover AGENT_WORKTREE_ROOT by hand. Now each candidate
# is proved by creating and removing a probe file (requiring its parent volume
# directory to exist so an unmounted subdir is never fabricated), the order is
# extreme-capacity -> SSD root -> shared-capacity, the boot disk is used only
# when no SSD is attached, and when no candidate can be written the script
# refuses here, once, naming the variable.
# The function is inline (not sourced) because the handover above runs
# origin/main's copy of this file from a temporary path.
# >>> choose_agent_worktree_root
agent_root_writable() {
  local d="$1" probe
  mkdir -p "$d" 2>/dev/null || return 1
  probe=$(mktemp "$d/.agent-workspace-probe.XXXXXX" 2>/dev/null) || return 1
  rm -f "$probe"
}

# usage: choose_agent_worktree_root <repo> <ssd agent-work dir> <boot-disk fallback>
# Prints the chosen root on stdout; refuses (exit status 1) with one message.
choose_agent_worktree_root() {
  local repo="$1" ssd="$2" boot="$3" cand
  if [ -n "${AGENT_WORKTREE_ROOT:-}" ]; then
    if agent_root_writable "$AGENT_WORKTREE_ROOT"; then
      printf '%s\n' "$AGENT_WORKTREE_ROOT"
      return 0
    fi
    echo "REFUSED: AGENT_WORKTREE_ROOT=$AGENT_WORKTREE_ROOT is not writable. Set AGENT_WORKTREE_ROOT to a writable directory, for example $ssd/extreme-capacity/$repo." >&2
    return 1
  fi
  if [ -d "$ssd" ]; then
    for cand in "$ssd/extreme-capacity/$repo" "$ssd/$repo" "$ssd/shared-capacity/$repo"; do
      if [ -d "${cand%/*}" ] && agent_root_writable "$cand"; then
        printf '%s\n' "$cand"
        return 0
      fi
    done
    echo "REFUSED: no writable worktree root on the SSD ($ssd/extreme-capacity/$repo, $ssd/$repo and $ssd/shared-capacity/$repo all refused a write), and the boot disk is not used while the SSD is attached. Set AGENT_WORKTREE_ROOT to a writable directory on the SSD." >&2
    return 1
  fi
  if agent_root_writable "$boot"; then
    echo "note: $ssd is not mounted; falling back to the boot disk." >&2
    printf '%s\n' "$boot"
    return 0
  fi
  echo "REFUSED: $ssd is not mounted and $boot is not writable. Set AGENT_WORKTREE_ROOT to a writable directory." >&2
  return 1
}
# <<< choose_agent_worktree_root
SSD_TREES="/Volumes/SmarterWork/agent-work"
TREES=$(choose_agent_worktree_root "$REPO" "$SSD_TREES" "$HOME/Documents/.agent-trees/$REPO") || exit 1

SAFE_AGENT=$(printf '%s' "$AGENT" | tr -c 'A-Za-z0-9._-' '-')
BRANCH="agent/${SAFE_AGENT}/$(printf '%s' "$SLUG" | sed 's#^agent/[^/]*/##')"
DIR="$TREES/$SAFE_AGENT"

# ── ONE CHECKOUT AT A TIME, AND ONLY WHAT THE LANE NEEDS (2026-11-18) ──────
#
# Measured on 2026-11-18 about 13:00 Chicago: six or more agents were running
# full `git worktree add` / `git reset --hard` checkouts of this 40,000-plus
# file tree at the same moment, the Mac's load average sat at 41, and a
# checkout that finishes in about 40 seconds on its own hung for over ten
# minutes. Two were cut off half way (index staged as all-deleted, files
# untracked), and one of those half-made trees belonged to a second lane
# working the same incident as the first.
#
# So the checkout itself is serialized machine-wide: a mkdir lock in the
# shared git directory, held only for the `worktree add`. A lock whose holder
# process has exited (or that never got a holder written within a minute) is
# taken over, so a killed agent never wedges the next one. The wait is bounded
# by AGENT_CHECKOUT_WAIT_SECONDS (default 900) and then refuses loudly rather
# than adding one more full checkout to the pile.
#
# AGENT_SPARSE_PATHS="dir1 dir2" opts a lane into a cone sparse checkout of
# those directories plus .husky, scripts and docs/agent-policy (root files
# always come along). Use it only for a lane whose push does not need the
# whole tree.
#
# THE TWO EVIDENCE FOLDERS STAY OUT BY DEFAULT (2026-12-30). The tree had grown to
# 93,000 files, and `git status` reads every one from the external drives (over 20
# seconds on a busy Mac, 8 without these two). docs/evidence (33,000 files) and
# server/release-evidence (8,000) are 45% of the files, and almost no lane opens them. Git keeps them in the index as "not
# checked out": they are not deletions, a commit carries them unchanged, and every
# other path is there. One line brings them back, printed when the tree is made:
#   git sparse-checkout disable
# AGENT_FULL_CHECKOUT=1 makes the full tree from the start.
EVIDENCE_FOLDERS="docs/evidence server/release-evidence"
# The lock lives in the shared git directory, resolved only when a tree is
# actually being created (agent-checkout.lock).
CHECKOUT_LOCK="${CHECKOUT_LOCK:-}"

acquire_checkout_lock() {
  local waited=0 holder limit="${AGENT_CHECKOUT_WAIT_SECONDS:-900}"
  [ -n "$CHECKOUT_LOCK" ] || CHECKOUT_LOCK="$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir)/agent-checkout.lock"
  # mkdir alone does not name the winner on Ubuntu 26.04 (Rust coreutils answers
  # 0 to several racing callers); creating pid under noclobber does.
  while ! { mkdir "$CHECKOUT_LOCK" 2>/dev/null && (set -C; echo $$ > "$CHECKOUT_LOCK/pid") 2>/dev/null; }; do
    holder="$(cat "$CHECKOUT_LOCK/pid" 2>/dev/null || true)"
    if { [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; } \
       || { [ -z "$holder" ] && [ -n "$(find "$CHECKOUT_LOCK" -maxdepth 0 -mmin +1 2>/dev/null)" ]; }; then
      echo "# checkout lock left by ${holder:-a process that never registered}; taking it over" >&2
      mv "$CHECKOUT_LOCK" "${CHECKOUT_LOCK}.stale.$$" 2>/dev/null && rm -rf "${CHECKOUT_LOCK}.stale.$$" || true
      continue
    fi
    if [ "$waited" -ge "$limit" ]; then
      echo "another agent's checkout (pid ${holder:-unknown}) has held $CHECKOUT_LOCK for ${limit}s;" >&2
      echo "refusing rather than adding a second full checkout. Raise AGENT_CHECKOUT_WAIT_SECONDS to wait longer." >&2
      return 1
    fi
    [ "$waited" -eq 0 ] && echo "# waiting for another agent's checkout to finish (pid ${holder:-starting})..." >&2
    sleep 2
    waited=$((waited + 2))
  done
  trap 'rm -rf "$CHECKOUT_LOCK"' EXIT INT TERM
}

release_checkout_lock() {
  rm -rf "$CHECKOUT_LOCK"
  trap - EXIT INT TERM
}

create_worktree() {
  local rc=0 lean=""
  # shellcheck disable=SC2086
  [ "${AGENT_FULL_CHECKOUT:-}" = 1 ] || [ -z "$(git -C "$ROOT" ls-tree origin/main $EVIDENCE_FOLDERS)" ] || lean=1
  acquire_checkout_lock || return 1
  if [ -n "${AGENT_SPARSE_PATHS:-}" ]; then
    git -C "$ROOT" worktree add --no-checkout -b "$BRANCH" "$DIR" origin/main >/dev/null || rc=$?
    if [ "$rc" -eq 0 ]; then
      # shellcheck disable=SC2086 # the paths are a word list by design
      git -C "$DIR" sparse-checkout set --cone .husky scripts docs/agent-policy $AGENT_SPARSE_PATHS \
        && git -C "$DIR" read-tree -mu HEAD || rc=$?
    fi
  else
    git -C "$ROOT" worktree add ${lean:+--no-checkout} -b "$BRANCH" "$DIR" origin/main >/dev/null || rc=$?
    if [ "$rc" -eq 0 ] && [ -n "$lean" ]; then
      # shellcheck disable=SC2086 # the folders are a word list by design
      { echo '/*'; printf '!/%s/\n' $EVIDENCE_FOLDERS; } | git -C "$DIR" sparse-checkout set --no-cone --stdin \
        && git -C "$DIR" read-tree -mu HEAD || rc=$?
    fi
  fi
  release_checkout_lock
  return "$rc"
}

# MAC_DEPENDENCIES_CI_ONLY_V1
# User policy, 2026-09-11: Mac worktrees receive no dependency copies or installs.
# APFS clones still grow when tools write them, and the fallback is a full copy.
# Superseded in part September 17: applicable local prechecks must run before
# push. The helper still never copies or installs Mac dependencies. Prepare
# exact locked dependencies explicitly in a unique owned SSD checkout after
# checking mounted/writable storage and ensuring node_modules is not shared.
# Existing shared tools may be read without mutation. Non-Mac behavior is unchanged.
#
# 2026-08-23. This used to be `ln -s`, and a symlink is not a safe thing to hand
# an agent, because npm WRITES THROUGH IT. `npm ci` deletes node_modules before
# reinstalling, so one `npm ci` in one worktree deleted the MAIN CLONE's install
# that all 79 trees share. tsc and vitest vanished everywhere at once, agents
# reasonably concluded their own tree was broken, and ran npm ci again - which
# is a loop that sustains itself. It gutted the shared tree three times in one
# afternoon, and two separate agents reported it independently.
#
# `cp -Rc` is an APFS clone: about five seconds, and copy-on-write, so it costs
# no real disk until something modifies it. Each tree now owns its node_modules
# outright. This historical approach is no longer permitted on the Mac.
#
# 2026-08-25: EVERY PACKAGE ROOT, AND ON EVERY ENTRY - NOT JUST AT CREATION.
#
# Two holes, both measured on this machine:
#
#   1. This block only ever knew about the repo root. `server/` is its own
#      package with its own node_modules, and NOTHING provisioned it, so
#      124 of 162 Club Arena trees could not run the ENGINE's tsc or vitest
#      at all. That is the highest-stakes code in the repo, and the pre-push
#      hook responds to a missing vitest by printing a WARNING and skipping
#      the test gate - so "NEVER PUSH A RED TEST" was unenforceable in the
#      large majority of trees, silently, for anyone touching server/**.
#      A gate that has quietly stopped running looks exactly like a gate
#      with nothing to complain about.
#
#   2. It ran only when the tree was first created. Provisioning takes a few
#      seconds, and an agent whose session is interrupted inside that window
#      leaves an unprovisioned tree that NOTHING ever repairs - it is skipped
#      forever after, because the `git worktree add` has already happened.
#      That is where the 8 trees with no root node_modules came from.
#
# So: provision every package root, every time this script is run, and repair
# what is missing rather than assuming creation succeeded. Cloning is a no-op
# when the directory is already there, so the steady-state cost is one `[ -e ]`
# per package root.
# THE INSTALL THAT RUNS IN THE TREE (2026-11-07). `--ignore-scripts` because the
# root's `prepare` only re-points core.hooksPath, which ensure-hooks.sh already
# did, and no install here may run a lifecycle script in an unreviewed tree.
# Every path that ends in "run npm ci yourself" prints THIS command verbatim,
# because twice today a fresh worktree reached `.husky/pre-push` with no
# server/node_modules and was BLOCKED with "required local server dependencies
# are incomplete" and no command to type.
TREE_NPM_CI="npm ci --ignore-scripts --no-audit --no-fund"

# NEVER ALLOW A WORKTREE node_modules SYMLINK TO SURVIVE OR BE INSTALLED THROUGH (2026-11-28).
# `npm ci` / `npm install` deletes and rewrites through a symlinked node_modules,
# gutting the shared clone's install for every worktree on the machine at once.
# Refuse read-only (without mutating the link or its target) and name the exact
# safe unlink + isolated install command.
refuse_symlinked_node_modules() {
  local dst="$1" label="$2" target
  if [ -L "$dst/node_modules" ]; then
    target="$(readlink "$dst/node_modules" 2>/dev/null || echo 'unknown')"
    echo "REFUSED: $label ($dst/node_modules) is a symlink (-> $target)." >&2
    echo "  Running npm ci or npm install inside this worktree would write through the symlink and gut the shared node_modules." >&2
    echo "  Remove ONLY the worktree symlink (never the target), then install isolated dependencies:" >&2
    echo "    rm \"$dst/node_modules\" && (cd \"$dst\" && $TREE_NPM_CI)" >&2
    return 1
  fi
  return 0
}

install_in_tree() {
  # $1 = absolute package dir, $2 = label
  refuse_symlinked_node_modules "$1" "$2" || return 1
  if ! command -v npm >/dev/null 2>&1; then
    echo "# $2: npm is not on PATH - run: (cd \"$1\" && $TREE_NPM_CI)" >&2
    return 0
  fi
  echo "# $2: installing this tree's lockfile exactly ($TREE_NPM_CI, about a minute)..." >&2
  (cd "$1" && $TREE_NPM_CI 2>&1 | tail -3 | sed "s/^/#   /" >&2) || true
  if node_modules_matches_lockfile "$1/node_modules" "$1/package-lock.json"; then
    echo "# $2: now matches this tree's lockfile" >&2
  else
    echo "# $2: STILL does not match this tree's lockfile - run: (cd \"$1\" && $TREE_NPM_CI) and read its output" >&2
  fi
}

provision_node_modules() {
  # $1 = package dir relative to the repo root ("" for the root itself)
  local rel="$1"
  local src="$ROOT${rel:+/$rel}"
  local dst="$DIR${rel:+/$rel}"
  local label="${rel:-.}/node_modules"

  refuse_symlinked_node_modules "$dst" "$label" || return 1

  if [ "$(uname -s)" = Darwin ]; then
    echo "# $label: automatic Mac provisioning disabled; prepare owned SSD dependencies for required local prechecks" >&2
    if [ -f "$dst/package.json" ] && [ -f "$dst/package-lock.json" ] \
       && ! node_modules_matches_lockfile "$dst/node_modules" "$dst/package-lock.json"; then
      echo "#   the pre-push hook will BLOCK without it; run: (cd \"$dst\" && $TREE_NPM_CI)" >&2
    fi
    return 0
  fi

  [ -d "$dst" ] || return 0
  # A directory is not a package. Without this, a branch where server/ exists
  # but carries no manifest still gets ~700 packages dropped into it.
  [ -f "$dst/package.json" ] || return 0

  if [ -e "$dst/node_modules" ]; then
    # Reused worktree lockfile parity (2026-12-02): a pre-existing server/node_modules
    # or root node_modules whose lockfile moved would otherwise slip past presence checks
    # and fail pre-push later. Repair only in-tree when non-Mac lockfile drifts.
    if [ -f "$dst/package-lock.json" ] \
       && ! node_modules_matches_lockfile "$dst/node_modules" "$dst/package-lock.json"; then
      echo "# $label: existing install does not satisfy this tree's lockfile; syncing in-tree" >&2
      install_in_tree "$dst" "$label"
    fi
    return 0
  fi

  # PRESENT IS NOT USABLE, at the source either (2026-09-08). The World Hub's
  # main clone held ONE package (typescript) after an interrupted install and a
  # rolled-back install, and every tree claimed that day cloned that one
  # package and came up with no `next`, no `tsc` and a dead pre-push hook.
  # So the source is judged by its payload, and when it fails the judgement
  # the freshest sibling tree whose lockfile matches the main clone's donates
  # instead. A donor with a different lockfile is not a donor: it would hand
  # this tree somebody else's dependency set.
  if ! node_modules_usable "$src/node_modules" "$rel"; then
    local donor
    donor="$(find_node_modules_donor "$rel")"
    if [ -n "$donor" ]; then
      echo "# $label: the main clone's copy is hollow; cloning from $donor instead" >&2
      src="${donor%/node_modules}"
      src="${src%"${rel:+/$rel}"}"
    elif [ -z "$rel" ] && [ -x "$ROOT/scripts/check-node-modules.sh" ]; then
      echo "# $label: the main clone's copy is hollow and no sibling can donate; repairing the main clone" >&2
      bash "$ROOT/scripts/check-node-modules.sh" 2>&1 | sed "s/^/#   /" >&2 || true
    fi
  fi

  if [ ! -d "$src/node_modules" ]; then
    # Silence here is how the server/ hole survived: nothing was provisioned
    # and nothing said so. And a MESSAGE is how it survived a second time
    # (2026-11-07): the clone had nothing to donate, this line told the agent
    # to run npm ci, and the agent met the pre-push BLOCK instead. The tree
    # owns its node_modules, so install it here, root and server/ alike.
    echo "# $label: the main clone has none either - installing in the tree" >&2
    [ -f "$dst/package-lock.json" ] && install_in_tree "$dst" "$label"
    return 0
  fi

  # THE TREE'S OWN LOCKFILE IS THE JUDGE (2026-09-10). Usable is not current.
  # The Club Arena main clone sat 25 commits behind origin/main with 400 dirty
  # entries, and its install matched its OWN old lockfile perfectly - typescript,
  # tsc, 319 packages, every test above green - while the tree being claimed was
  # cut from origin/main and needed 430. Every tree cloned that day came up with
  # `tsc` failing on a package that was not there, and every agent ran `npm ci`
  # by hand after reading the same confusing error. The donor search could not
  # help: it compared candidates against the MAIN CLONE's lockfile, which was
  # the stale one. So the reference is the lockfile this tree will actually run
  # with, for the source and for every donor alike.
  if [ -f "$dst/package-lock.json" ] \
     && ! node_modules_matches_lockfile "$src/node_modules" "$dst/package-lock.json"; then
    local fresh
    fresh="$(find_node_modules_donor "$rel")"
    if [ -n "$fresh" ]; then
      echo "# $label: the main clone's install is behind this tree's lockfile; cloning from $fresh instead" >&2
      src="${fresh%/node_modules}"
      src="${src%${rel:+/$rel}}"
    else
      echo "# $label: no install on this machine matches this tree's lockfile; $TREE_NPM_CI runs here after the clone" >&2
    fi
  fi

  # ATOMIC, because `[ -e ]` above is a presence test and not a completeness
  # test. Copying straight to the destination means any interruption - a killed
  # session, a full disk, a TCC prompt - leaves a partial tree that every later
  # run then treats as provisioned forever. That is the exact hole this block
  # was written to close, and the first version of it reintroduced the hole one
  # line below the fix. Build beside the target, then rename.
  #
  # It also means we never copy ONTO an existing directory, which is what
  # produces node_modules/node_modules and poisons a tree permanently.
  local tmp="$dst/.node_modules-provision.$$"
  rm -rf "$dst"/.node_modules-provision.* 2>/dev/null || true

  if cp -Rc "$src/node_modules" "$tmp" 2>/dev/null; then
    mv "$tmp" "$dst/node_modules" && echo "# $label: cloned from $src (copy-on-write, no extra disk)" >&2
  elif cp -R "$src/node_modules" "$tmp" 2>/dev/null; then
    # Not APFS. Slower and it really does use the disk, but still ISOLATED,
    # which is the property that matters.
    mv "$tmp" "$dst/node_modules" && echo "# $label: copied from $src (no copy-on-write here)" >&2
  else
    rm -rf "$tmp" 2>/dev/null || true
    echo "# $label: could not be cloned - installing in the tree instead" >&2
    [ -f "$dst/package-lock.json" ] && install_in_tree "$dst" "$label"
    return 0
  fi

  # A clone that does not satisfy this tree's lockfile is finished by npm, in
  # THIS tree, which the 2026-08-23 note above established is safe: the tree
  # owns its node_modules outright. About a minute, and it is the minute every
  # agent was already spending by hand, after a failed hook, without knowing why.
  if [ -f "$dst/package-lock.json" ] \
     && ! node_modules_matches_lockfile "$dst/node_modules" "$dst/package-lock.json"; then
    install_in_tree "$dst" "$label"
  fi
}

# Does an install satisfy a lockfile? npm records what it installed in
# node_modules/.package-lock.json; every top-level, non-optional package the
# lockfile names must be there at the lockfile's version. Optional packages are
# skipped on purpose: npm populates exactly one platform binary per family and
# leaves the other twenty-three directories empty by design. Without node the
# only honest answer is the two lockfiles being the same bytes.
node_modules_matches_lockfile() {
  local nm="$1" lock="$2"
  [ -f "$lock" ] || return 0
  [ -f "$nm/.package-lock.json" ] || return 1
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("fs");
      const have = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).packages || {};
      const want = JSON.parse(fs.readFileSync(process.argv[2], "utf8")).packages || {};
      for (const [k, v] of Object.entries(want)) {
        if (!k.startsWith("node_modules/") || k.indexOf("node_modules/", 13) !== -1 || v.optional) continue;
        if (!have[k] || have[k].version !== v.version) process.exit(1);
      }
    ' "$nm/.package-lock.json" "$lock"
  else
    cmp -s "$(dirname "$nm")/package-lock.json" "$lock"
  fi
}

# A node_modules that can actually run the hooks and the build. The root needs
# the type checker binary and a real population; a nested package just needs
# more than a rolled-back handful.
node_modules_usable() {
  local nm="$1" rel="$2" n
  [ -d "$nm" ] || return 1
  n=$(ls "$nm" 2>/dev/null | wc -l | tr -d ' ')
  if [ -z "$rel" ]; then
    [ -f "$nm/typescript/package.json" ] || return 1
    [ -x "$nm/.bin/tsc" ] || return 1
    [ "$n" -ge 100 ] || return 1
  else
    [ "$n" -ge 5 ] || return 1
  fi
  return 0
}

# The freshest sibling tree with a usable node_modules AND a package-lock.json
# byte-identical to THIS TREE's (2026-09-10: it used to be the main clone's,
# which is the stale one whenever the main clone is behind), whose install
# satisfies that lockfile. Prints the node_modules path, or nothing.
find_node_modules_donor() {
  local rel="$1" cand nm best="" best_t=0 t
  local lock="$DIR${rel:+/$rel}/package-lock.json"
  [ -f "$lock" ] || lock="$ROOT${rel:+/$rel}/package-lock.json"
  [ -d "$TREES" ] || return 0
  for cand in "$TREES"/*/; do
    cand="${cand%/}"
    [ "$cand" = "$DIR" ] && continue
    nm="$cand${rel:+/$rel}/node_modules"
    node_modules_usable "$nm" "$rel" || continue
    cmp -s "$cand${rel:+/$rel}/package-lock.json" "$lock" || continue
    node_modules_matches_lockfile "$nm" "$lock" || continue
    t=$(stat -f %m "$nm" 2>/dev/null || stat -c %Y "$nm" 2>/dev/null || echo 0)
    if [ "$t" -gt "$best_t" ]; then best="$nm"; best_t="$t"; fi
  done
  [ -n "$best" ] && printf '%s\n' "$best"
  return 0
}

# EVERY package root, discovered rather than listed. The first version of this
# was `for _pkg in server`, under a comment promising "every nested package that
# carries its own manifest" - so the next package added would have been silently
# unprovisioned, which is the same failure one package later.
provision_all_package_roots() {
  local _nested _manifest
  _nested="$(cd "$ROOT" 2>/dev/null && find . -name package.json \
    -not -path '*/node_modules/*' -not -path './.git/*' \
    -not -path './.cowork-trees/*' -not -path './.agent-trees/*' \
    -mindepth 2 -maxdepth 3 2>/dev/null | sed 's|^\./||')"
  # Preflight EVERY package root before any clone/install runs so a symlinked
  # nested package (e.g. server/node_modules) aborts cleanly without side effects.
  refuse_symlinked_node_modules "$DIR" "./node_modules" || return 1
  while IFS= read -r _manifest; do
    [ -n "$_manifest" ] || continue
    local _rel="${_manifest%/package.json}"
    refuse_symlinked_node_modules "$DIR/$_rel" "$_rel/node_modules" || return 1
  done <<EOF_SYMLINK_PREFLIGHT
$_nested
EOF_SYMLINK_PREFLIGHT

  provision_node_modules ""
  while IFS= read -r _manifest; do
    [ -n "$_manifest" ] || continue
    provision_node_modules "${_manifest%/package.json}"
  done <<EOF_PKGS
$_nested
EOF_PKGS
}

# ── PRESENT IS NOT THE SAME AS USABLE (2026-08-25) ──
#
# A swarm agent lost a session to this: its provisioned server/node_modules
# contained @rollup/rollup-darwin-arm64 as an EMPTY DIRECTORY, so vitest died
# at startup with ERR_MODULE_NOT_FOUND and the tree looked fully provisioned by
# every check we had. The empty directory came from the main clone - the repo
# root had the real .node binary and server/ had the hollow shell - so every
# tree cloned from it inherited a server test runner that could not start.
#
# That is the same lie as `[ -e node_modules ]`, one level down: the thing is
# there, and it does not work. Platform-native optional dependencies are where
# it bites, because npm installs exactly one per platform and a partial or
# interrupted install leaves the directory without its binary.
#
# So verify the payload, not the path. Repair from whichever copy in this
# repository actually has the binary.
verify_native_deps() {
  # Repairing an existing shared link would mutate every consumer. On the Mac
  # this path must neither copy native packages nor remove incomplete ones.
  [ "$(uname -s)" = Darwin ] && return 0
  local dst="$1"
  refuse_symlinked_node_modules "$dst" "$dst/node_modules" || return 1
  [ -d "$dst/node_modules" ] || return 0

  # ONLY THIS PLATFORM'S PACKAGE. npm creates a directory for every platform in
  # optionalDependencies and populates exactly one - the host's. So 23 of the 24
  # @esbuild/* directories are empty ON PURPOSE, and a check that calls an empty
  # directory broken invents two dozen faults and buries the one real one.
  local plat
  plat="$(node -p 'process.platform + "-" + process.arch' 2>/dev/null)" || return 0
  [ -n "$plat" ] || return 0

  local pkg name donor cand
  for pkg in "$dst/node_modules/@rollup/rollup-$plat" "$dst/node_modules/@esbuild/$plat"; do
    [ -d "$pkg" ] || continue

    # HOLLOW is the signature, not "no .node" - rollup ships a .node and esbuild
    # ships bin/esbuild, so testing for one file type invents a fault in the
    # other. A package npm left half-installed has its manifest and nothing to
    # run. Count the payload instead.
    [ -n "$(find "$pkg" -type f ! -name 'package.json' ! -name 'README.md' ! -name 'LICENSE*' 2>/dev/null | head -1)" ] && continue

    name="$(basename "$pkg")"
    donor=""
    for cand in "$ROOT/node_modules/@rollup/rollup-$plat" "$ROOT/node_modules/@esbuild/$plat" \
                "$ROOT/server/node_modules/@rollup/rollup-$plat" "$ROOT/server/node_modules/@esbuild/$plat"; do
      [ -d "$cand" ] || continue
      [ "$(basename "$cand")" = "$name" ] || continue
      [ -n "$(find "$cand" -type f ! -name 'package.json' ! -name 'README.md' ! -name 'LICENSE*' 2>/dev/null | head -1)" ] \
        && { donor="$cand"; break; }
    done

    if [ -n "$donor" ]; then
      rm -rf "$pkg" 2>/dev/null
      cp -Rc "$donor" "$pkg" 2>/dev/null || cp -R "$donor" "$pkg" 2>/dev/null
      echo "# native dep repaired: $name (it was installed empty)" >&2
    else
      echo "# native dep $name is empty and no good copy exists in this repo - run: (cd \"$dst\" && $TREE_NPM_CI)" >&2
    fi
  done
  return 0
}

verify_all_native_deps() {
  verify_native_deps "$DIR"
  [ -d "$DIR/server" ] && verify_native_deps "$DIR/server"
  return 0
}


git -C "$ROOT" fetch origin main --quiet

if [ -d "$DIR" ] && git -C "$DIR" rev-parse --git-dir >/dev/null 2>&1; then
  # Reuse. Refuse to move an agent off work it has not committed - that is the
  # exact destruction this script exists to prevent.
  if [ -n "$(git -C "$DIR" status --porcelain)" ]; then
    CUR=$(git -C "$DIR" branch --show-current)
    echo "# NOTE: $DIR has uncommitted changes on '$CUR'." >&2
    echo "# Leaving it exactly as it is. Commit or push that work first." >&2

    # ── AND SAY HOW OLD IT IS, AND WHOSE IT IS (2026-08-31) ───────────────
    #
    # The two lines above protect the agent's uncommitted WORK, which is right,
    # and they are also the lines that quietly hand them a STALE BASE. The
    # fresh path below checks out from origin/main; this path deliberately does
    # not, so a tree reused days later is still branched wherever it was
    # branched, and nothing on screen says so.
    #
    # PR #2058 was built in exactly this state. The tree was 20 commits behind
    # and held four modified files belonging to a previous session. Another PR
    # had since changed an assertion in TournamentRecurringService.test.ts, so
    # CI failed on a test the agent never touched and could not see - and the
    # agent then guessed at the cause, which was the expensive part.
    #
    # This is a NOTE, not a refusal. Refusing here would strand exactly the
    # uncommitted work this block exists to protect, and rebasing is the
    # agent's call once their work is committed - never this script's, while
    # their edits are still loose on the floor. Failures are swallowed: a
    # missing upstream ref or a detached HEAD must never break a workspace
    # claim over a courtesy message.
    DIRTY_FILES=$(git -C "$DIR" status --porcelain | wc -l | tr -d ' ')
    echo "# $DIRTY_FILES uncommitted file(s) here. Run 'git status' before you stage:" >&2
    echo "# some of them may belong to whoever used this tree last, not to you." >&2
    BEHIND=$(git -C "$DIR" rev-list --count HEAD..origin/main 2>/dev/null || echo 0)
    if [ "${BEHIND:-0}" -gt 0 ]; then
      echo "# STALE BASE: this tree is $BEHIND commit(s) behind origin/main." >&2
      if [ "${BEHIND:-0}" -ge 10 ]; then
        echo "# That is far enough back to fail CI on tests you never touched." >&2
      fi
      echo "# Once your work is committed:  git -C '$DIR' merge origin/main" >&2
    fi
    # DEPENDENCIES ARE STILL REPAIRED ON THE WAY OUT (2026-08-25).
    #
    # This early return protects the agent's uncommitted WORK, which is right.
    # But it used to skip provisioning too, and provisioning touches no tracked
    # file, no branch and no index - it only adds node_modules that is missing.
    # So the one moment an agent most needs a repair (mid-task, tests suddenly
    # not running) was the one moment this script refused to give them one, and
    # re-running it looked like a no-op.
    #
    # A swarm agent lost a session to exactly that: a hollow
    # @rollup/rollup-darwin-arm64 in its server/node_modules, vitest dead at
    # startup, and a workspace script that said "leaving it as it is" and did.
    provision_all_package_roots
    verify_all_native_deps
    # smarter-poker-workers carries no policy bundle; its tree was made and then
    # this script exited 1 (2026-12-24). A bundle that is there must still pass.
    if [ -f "$DIR/docs/agent-policy/agent-policy.mjs" ]; then
      node "$DIR/docs/agent-policy/agent-policy.mjs" check >&2
      echo "# Read current policy: node '$DIR/docs/agent-policy/agent-policy.mjs' read" >&2
    fi
    [ "$MODE" = "--print-path" ] && echo "$DIR" || echo "cd '$DIR'"
    exit 0
  fi
  CURRENT_BRANCH="$(git -C "$DIR" branch --show-current)"
  if [ "$CURRENT_BRANCH" != "$BRANCH" ]; then
    echo "workspace path $DIR already belongs to branch '$CURRENT_BRANCH'; choose a different agent name" >&2
    exit 1
  fi
else
  mkdir -p "$TREES"
  if git -C "$ROOT" show-ref --verify --quiet "refs/heads/$BRANCH"; then
    echo "branch '$BRANCH' already exists without its expected worktree; choose a new slug" >&2
    exit 1
  fi
  create_worktree || exit 1
fi

# The one identity this estate can deploy under. Vercel refuses to build a
# commit whose author it cannot resolve to a GitHub user; the deployment goes
# to BLOCKED with no logs. Setting it here means an agent cannot get it wrong,
# and scripts/guard-commit-identity.sh catches anyone working outside this tree.
git -C "$DIR" config user.name  "Smarter-Poker"
git -C "$DIR" config user.email "254329056+Smarter-Poker@users.noreply.github.com"

# HOOKS AND DEPENDENCIES BEFORE THE FIRST COMMIT, NOT AFTER.
# 2026-08-23: a fresh worktree had neither, and both failures were silent.
# core.hooksPath pointed at the gitignored .husky/_, so git ran no hooks here at
# all; and with no node_modules the hooks that did run went to the network.
bash "$ROOT/scripts/ensure-hooks.sh" 2>&1 | sed "s/^/# /" >&2 || true

# The link above is shared, and npm run inside ANY worktree writes through it.
# Twice on 2026-08-23 that left ~285 package directories empty and broke the
# hooks in every tree at once, with only an ERR_MODULE_NOT_FOUND to go on.
# Probe it here - the one moment an agent is guaranteed to be looking - and
# repair rather than report.
bash "$ROOT/scripts/check-node-modules.sh" --check 2>&1 | sed "s/^/# /" >&2 || true

# Every other guard in this estate queries GitHub, so all of them are blind to
# work that never reached it. Ten commits sat in worktrees for nineteen hours on
# 2026-08-23 and nothing noticed. An agent claiming a workspace is the most
# frequent moment anybody looks at this machine, so the scan happens here.
#
# IT COUNTS, IT NO LONGER READS EVERY TREE (2026-12-30). This ran
# check-unpushed-work.sh, which runs `git status` in every worktree of the machine:
# 575 of them, six seconds and more each on the external drives. That evening nine
# claims were in it at once, the oldest for 24 minutes, each slowing the drives for
# everybody else, and it is most of what "a new worktree takes over ten minutes"
# was. The count below is one read of the shared .git. The audit is still there to
# be run on purpose.
_TIPS=$(git -C "$ROOT" worktree list --porcelain | sed -n 's/^HEAD //p' | sort -u) || true
_LOCAL_ONLY=$(comm -12 <(printf '%s\n' "$_TIPS") \
  <(printf '%s\n--not\n--remotes\n' "$_TIPS" | git -C "$ROOT" rev-list --stdin 2>/dev/null | sort) | wc -l | tr -d ' ') || true
if [ "${_LOCAL_ONLY:-0}" -gt 0 ]; then
  echo "# $_LOCAL_ONLY worktree(s) here end in a commit no remote branch has (squash-merged ones included)." >&2
  echo "#   which ones, and uncommitted files (slow): bash scripts/check-unpushed-work.sh" >&2
fi

# The freshness scan is the same argument one guard over, and until 2026-09-21
# it was the one with no reader at all. `.husky/pre-push` was its ONLY caller
# anywhere in this repo - no workflow references it - and
# `scripts/guard-shared-clone.sh` forbids pushing from ~/Documents/club-arena.
# So the single tree every Cowork agent is pointed at, and the tree an agent
# LOADS `CLAUDE.md` and `.claude/skills/**` out of, was the one tree the check
# never ran in. On 2026-09-21 it was found 258 commits and four days behind,
# serving the SUPERSEDED September 16 owner instruction: every agent that read
# it was told it was a read-only helper waiting in a numbered release queue,
# which the September 17 instruction on origin/main had already revoked.
#
# The jam was not the 2026-09-12 one. No commit sat on local main - HEAD was a
# clean ancestor of origin/main. 1218 tracked files were dirty, so
# `git merge --ff-only` refused with "Your local changes would be overwritten",
# and the estate runs it as `pull -q --ff-only` into a log nobody reads.
#
# Same placement and same reason as the scan above: an agent claiming a
# workspace is the most frequent moment anybody looks at this machine. ADVISORY
# and never blocking - CLAUDE.md 10.87 rule 1 is explicit that a freshness
# guard which can wedge every push is worse than the staleness it reports.
bash "$ROOT/scripts/check-checkout-freshness.sh" --quiet 2>&1 | sed "s/^/# /" >&2 || true

provision_all_package_roots
verify_all_native_deps

# smarter-poker-workers carries no policy bundle; its tree was made and then
# this script exited 1 (2026-12-24). A bundle that is there must still pass.
if [ -f "$DIR/docs/agent-policy/agent-policy.mjs" ]; then
  node "$DIR/docs/agent-policy/agent-policy.mjs" check >&2
  echo "# Read current policy: node '$DIR/docs/agent-policy/agent-policy.mjs' read" >&2
fi
echo "# worktree: $DIR" >&2
echo "# branch:   $BRANCH  (from origin/main)" >&2
# shellcheck disable=SC2086
for _folder in $EVIDENCE_FOLDERS; do
  [ -d "$DIR/$_folder" ] || [ -z "$(git -C "$DIR" ls-tree HEAD "$_folder")" ] && continue
  echo "# not checked out: $_folder   (git sparse-checkout add $_folder brings it back)" >&2
done
if [ "$MODE" = "--print-path" ]; then
  echo "$DIR"
else
  echo "cd '$DIR'"
fi
