# Fix-Round Baseline — Design

**Date:** 2026-12-21
**Status:** Approved (Ken, 2026-12-21). Not yet implemented.
**Resolves:** findings 1.1, 1.2 and 3.3 of `docs/reviews/2026-12-21-lanes-3.5.0-review.md`.
Also fixes 1.4, because failover depends on it (§6.1).
**Builds on:** 2026-07-24-scope-gate-design.md, 2026-07-25-worktree-isolation-design.md,
2026-07-25-immutable-specs-design.md, 2026-07-26-claude-failover-design.md

## 1. Problem

The gate assumes a task is dispatched once, from a clean tree, and every
successful gate overwrites `.lanes/state/<task-id>.json`. Three failures
follow:

- **FIX rounds (1.2).** Round 1's work is uncommitted, so the gate refuses
  round 2. Committing it gets past the gate but moves `base_sha`, and
  round 1's out-of-scope files disappear from later audits.
- **Failover (3.3).** If Codex hits its limit after writing anything, the
  Claude failover is refused for the same reason.
- **Config (1.1).** The audit allowlists all of `.lanes`, so a delegate can
  empty `security_routed` in its worktree, audit clean, and have that merged.

The fix is one rule: **a task has one baseline, set by its first gate, and
everything after is judged against it.**

## 2. Approaches

| Approach | Trade-off | |
|---|---|---|
| Immutable record; uncommitted work carries across rounds | Needs a worktree, so carried work can only be the task's own | **Chosen** (set by the requirements) |
| Commit each round and keep the original base | Gives per-round diffs, but a controller commit looks the same as a delegate commit, which the audit must flag | Rejected |
| New task ID and worktree per round | Needs no re-gate, but round 1's work must be copied over and the baseline still splits | Rejected |

## 3. The baseline record

`.lanes/state/<task-id>.json`, in the main repo as today:

| Field | Meaning | Changes later? |
|---|---|---|
| `state_version` | `2` | never |
| `task`, `spec_path`, `touch`, `dispatched_at` | as today | never |
| `spec_sha256`, `spec_appendix_sha256` | as today, but hashed with CRLF read as LF | never |
| `base_sha` | HEAD at the first gate | never |
| `root` | the gated tree, relative to the main repo root (`.` for the main tree) | never |
| `config_sha256` | the main repo's whole `.lanes/config.json`, CRLF read as LF | never |
| `fix_rounds` | gated delta specs: `{round, path, sha256, gated_at}` | append only |

- The first gate creates the file with an exclusive create, so even a race
  cannot replace a record. Appending a round writes a temp file and renames it.
- The line-ending rule matches `syncIn`, which already treats CRLF-only
  differences as equal.
- An unreadable record, or one without `state_version: 2`, is refused by both
  gate and audit. The message says to recreate the worktree. **Finish
  in-flight tasks before upgrading.**

## 4. The gate

**Own worktree** means the gate runs in the linked worktree at
`.lanes/worktrees/<task-id>`, for that same task ID.

A tree at `.lanes/worktrees/<name>` may gate only the task named `<name>`. Any
other task ID is refused as `baseline_root`, before the record is looked up.
Otherwise a delegate could change the Task ID in its worktree's spec and get a
fresh baseline. Stream worktrees are covered too: highway tasks are always
gated in their own task worktrees.

A tree at `<main>/.lanes/worktrees/<name>` must also still belong to the
repository at `<main>`. If its `.git` has been replaced so that it resolves to
another repository, gate (`baseline_root`) and audit both refuse, whether they
are called from main or from inside that tree. Otherwise the delegate's own
tree would stand in for main's config, spec and records. The expected tree is
derived from the caller's real working directory, because a replaced `.git` can
misreport its own top level through `core.worktree`.

In a task's own worktree, HEAD must also be on `lanes/<task-id>`, because that
branch is what gets merged. A delegate could otherwise commit there, detach
HEAD back to `base_sha`, and hide the commit. The gate refuses as `head_moved`.
The audit sets `branch_changed: true` (a violation), and its
`commits_past_base` covers both HEAD and that branch.

### 4.1 First gate (no record)

As today, including the clean-tree check, plus:

- The tree's `.lanes/config.json` must match main's. If not, refuse and say
  to recreate the worktree.
- In its own worktree, the only uncommitted paths allowed are the task's spec
  and the config copy, since those are what `worktree create` puts there.
  Elsewhere the current allowlist stays, because sibling specs may
  legitimately be uncommitted in the main tree.

A dirty worktree with no record is still refused, so deleting a record never
turns existing work into "carried" work.

### 4.2 Re-gate (record exists)

Checked in this order. A refusal leaves the record untouched.

| Check | Refuses when | `check` |
|---|---|---|
| Same tree | the current root differs from `root` | `baseline_root` |
| HEAD | HEAD differs from `base_sha` | `head_moved` |
| Config | main's copy or this tree's copy differs from `config_sha256` | `config_changed` |
| Original spec | the body in this tree, or in main if a copy exists there, differs from `spec_sha256` | `spec_changed` |
| Earlier deltas | any recorded delta is missing or changed | `spec_changed` |
| Submitted spec | it is neither the original at `spec_path` nor a valid delta (§5) | `spec` |
| Routing and paths | as today | as today |
| Uncommitted work | allowed in the task's own worktree; elsewhere, as today | `clean_baseline` |

- Appended amendments are still fine: only the body is compared.
- Gating the same spec twice in one round must succeed, because the
  implementer and the dispatch hook each do it.
- The hook needs no change. It already runs the gate inside the worktree.
- Success output adds `regate`, `fix_round` (`0` for the original) and
  `carried`, the list of uncommitted paths.

### 4.3 When HEAD has moved

The task parks. The message names the base and the human's recovery command,
`git reset --soft <base_sha>`, which keeps the work and lets the next audit
see it. Agents and controllers don't run this themselves.

If HEAD is off the task branch, switching back first would leave work committed
elsewhere behind. The message then gives four commands, in order:
`git switch --detach`, `git reset --soft <base_sha>`,
`git switch lanes/<task-id>`, `git reset --soft <base_sha>`. They keep the
work and move no branch but the task's own.

Without a worktree, a reset would rewrite the human's own branch, so the message
gives no reset command and points to `worktree create` (§8).

The reviewer's rule for a delegate commit therefore changes from "FIX at
minimum" to REJECT, since a FIX could no longer be dispatched.

## 5. Delta specs

- **Location:** the task's own worktree, in `tasks_dir`. There is no copy in
  main, so nothing untracked can block the later merge.
- **Name:** `<task-id>.fix-<n>.md`, with `n` starting at 1.
- **Task ID:** the original's, unchanged. `audit --task` and the state lookup
  therefore work as they do now.
- **Marker:** a new Meta line, `- **Fix round**: <n>`.
- **Author:** the reviewer emits it; the controller writes it verbatim. It is
  committed with the task on APPROVE.

### 5.1 What the gate checks

1. The marker, filename and directory agree. A mismatch is refused.
2. `n` is the next unrecorded round, or the latest round with an identical
   hash (a repeat gate).
3. A gated delta is immutable. A correction takes the next number and counts
   toward `max_fix_rounds`. The controller enforces that cap, not the gate.
4. Every Touch entry equals an original entry, or is a literal path that an
   original entry matches. A new glob is refused, even a narrower one.

The subset rule keeps the contract honest, but enforcement doesn't rest on it:
audits always use the original Touch list.

### 5.2 Undoing out-of-scope files

The subset rule creates a gap. If round 1 wrote `src/extra.js`, the FIX is to
remove it, but the delta can't list it under Touch, and the delegate is told
to modify nothing else.

A delta may therefore include a `### Revert` table of paths to return to
their state at `base_sha` (decided: Ken, 2026-12-21):

- Each path must currently be `out_of_scope` in the cumulative audit.
  Forbidden paths are not eligible; those remain a REJECT.
- This check is skipped on a repeat gate of the same delta. Otherwise,
  failover would be refused when Codex had already reverted the file.
- Revert paths get the same path checks as Touch, on every gate. A path that
  leads through a link out of the tree is refused as `security_gate`.
- Touch may be empty if Revert is not.
- It grants no scope. A file that isn't fully restored is still flagged.

The delegate restores content with `git show <base_sha>:<path>` or deletes a
file it created, so it needs no git writes.

## 6. The audit

### 6.1 Always cumulative, always in the right tree

The audit compares `base_sha` with the current state against the original
`touch`, in every round. A delta never narrows or widens it.

It runs in the recorded `root`, wherever it was called from. Today, failover's
audit runs from main and reports `clean` for a worktree it never looked at
(1.4). If `root` no longer exists, the audit fails.

The audit also sets `head_moved: true` (a violation) when HEAD is not exactly
`base_sha`, the gate's own test, because work left on a HEAD behind the base has
no commits to list and its merge would bring nothing in.

### 6.2 Config

- **Task tree:** if `.lanes/config.json` is missing, isn't a regular file, or
  differs from `config_sha256`, it goes in `forbidden` with
  `list: "enforcement_config"`. The staged version must match either
  `config_sha256` or the version at `base_sha`, so a weakened config can't be
  hidden in the index.
- **Main:** if main's copy differs, the audit sets `main_config_changed: true`
  and the verdict is `violations`.

- **Case variants:** a changed path that equals `.lanes/config.json` only when
  case is ignored is `enforcement_config` too, on every platform. On Windows
  and macOS it would overwrite the real config after a merge.

This runs before the allowlist and overrides Touch. The copy that
`worktree create` makes of main's uncommitted config matches the hash, so
normal runs stay clean.

**Decided (Ken, 2026-12-21):** the hash covers the whole file. Changing any
setting mid-task, even with `/lanes-config`, stops in-flight tasks until the
exact file is restored or the task is restarted. Setting the old value back may
not restore it, since a write reformats the file. That is acceptable because config
is set at the start of a project, not while tasks are in flight.

### 6.3 Specs and the allowlist

- `spec_modified` is also true if main's copy of the original changed, or if
  any gated delta is missing or changed.
- Specs and the config must be regular files reached without passing through a
  link: in the gated tree, a link at any level below the root counts as changed,
  as does a staged entry that isn't a regular file. A project whose `tasks_dir`
  or `.lanes` is itself a link is therefore not supported.
- A staged version must match the recorded hash or, for the
  original, the version at `base_sha`.
- In a task's own worktree, the allowlist shrinks to the original spec, gated
  deltas and the unmodified config, compared as exact, case-sensitive paths.
  Sibling specs, plans, the ledger and other
  `.lanes` files become `out_of_scope`.
- Elsewhere the current allowlist stays, except for the config check.

## 7. `worktree create`

- After its existing refusals and base check pass, and before
  `git worktree add`, it deletes `.lanes/state/<task-id>.json`. If deletion
  fails, it stops. If `git worktree add` then fails, no record is left, which
  is safe.
- A refused create, such as "worktree already exists", leaves the record alone.
- It refuses a delta spec. Only an original starts a task.
- `worktree remove` keeps the record for inspection.

## 8. FIX rounds without a worktree

**They are not supported.** In a shared tree, the gate can't tell the
delegate's uncommitted work from anyone else's.

A first dispatch without a worktree still works, and repeat gates pass while
the tree is clean and HEAD hasn't moved. After a FIX verdict:

- Gating the delta is refused with `check: "fix_round"`, even on a clean tree.
- Re-gating the original is refused by `clean_baseline`, or by `head_moved` if
  the work was committed.
- Both `fix_round` and `clean_baseline` messages explain that FIX rounds need
  a worktree.

Unattended runs always use worktrees. In a manual run, the controller stops
and offers the human two choices:

1. Finish the fix by hand as KEEP work.
2. Set the work aside, run `worktree create`, and restart from round 1. This
   also clears the old record.

The same applies to reusing a task ID in the main tree after HEAD moves:
`worktree create` is the way to start over.

## 9. Failover onto partial work

Failover re-gates the same spec in the same worktree: the original in round 1,
or the current delta in a FIX round. §4.2 allows the partial work, and the
audit covers both implementers' changes together.

Two instructions change for `lanes-claude-implementer`:

- When the gate returns `carried` paths, read that diff before writing.
- On a re-gate, an acceptance command that already passes is not a blocker.
  The earlier attempt may have finished the work.

Out-of-scope files left by Codex are reported as deviations, not silently
removed.

## 10. Files to change

| File | Change |
|---|---|
| `bin/lanes-validate.mjs` | §3–§8 |
| `commands/lanes-run.md` | FIX step: write the delta, gate it, pass both specs to review. Failover: describe carried work; audit the task worktree |
| `commands/lanes-highway.md` | Same, where it restates failover |
| `skills/lanes/SKILL.md` | FIX handling, including runs without a worktree |
| `agents/lanes-implementer.md` | Accept deltas; let the dispatch prompt permit Revert paths; allow passing acceptance on a re-gate of the original, or when an earlier attempt already finished the delta |
| `agents/lanes-claude-implementer.md` | Accept deltas and Revert; §9 |
| `agents/lanes-reviewer.md` | Emit the delta format; review cumulatively against the original plus the latest delta; delegate commit → REJECT; new audit fields |
| `templates/TEMPLATE.md` | Delta format: Fix round, Touch subset, Revert |
| `commands/lanes-config.md` | Note that a change stops in-flight tasks |
| `docs/USER-GUIDE.md` | FIX rounds, mid-task config changes, upgrade note |

Merge steps in the run, highway and skill files name branches in full:
`refs/heads/lanes/<task-id>` and `refs/heads/highway/<id>`. A tag with the
branch's short name would otherwise win, and could carry an unaudited commit.

In a FIX round, the reviewer reruns both the original's acceptance command and
the delta's. Deltas set `Depends on: none`, since the original's dependencies
have already landed.

## 11. Tests to write first

Tests use the real validator in temp repos, as the suite does now. "Red" fails
on 3.5.0. "Guard" already passes and must keep passing.

### Required scenarios (`tests/baseline.test.mjs`, new; holds tests 1–32)

| # | Test | Expected | Now |
|---|---|---|---|
| 1 | Round 1 writes `src/extra.js`; gate `T2.fix-1.md`; make an in-scope edit; audit | Gate passes; `src/extra.js` is `out_of_scope`; `base_sha` unchanged | Red |
| 2 | Delegate adds a row to the original's Touch table, then the delta is gated | Audit: `spec_modified`. Gate: `spec_changed`. Recorded `touch` unchanged | Red |
| 3 | Delegate edits a gated delta's Touch table | Audit: `spec_modified`. Re-gate refused | Red |
| 4 | Delegate empties `security_routed` in the worktree config | Audit: `forbidden` with `enforcement_config`. Re-gate: `config_changed` | Red |
| 5 | Partial in-scope work, then the original is re-gated (failover) | Passes with `regate: true` and the path in `carried`; audit is clean | Red |
| 6 | As 5, but the partial work includes an out-of-scope file | Gate passes; audit flags the file | Red |

### Baseline and re-gate

| # | Test | Expected | Now |
|---|---|---|---|
| 7 | First gate | Record has every §3 field | Red |
| 8 | Gate twice with no changes | Both pass; record is byte-identical | Red |
| 9 | Commit round 1, then re-gate | `head_moved`; record unchanged | Red |
| 10 | As 9, then `git reset --soft <base_sha>` | Re-gate passes; audit sees the staged work | Red |
| 11 | Main's config changes after the first gate | Gate: `config_changed`. Audit: `main_config_changed` | Red |
| 12 | Main's copy of the original spec changes | Gate: `spec_changed` | Red |
| 13 | Amendment appended in main, then re-gate with carried work | Passes | Red |
| 14 | Dirty worktree with no record | Refused | Guard |
| 15 | Config or spec differs only by CRLF | Gate and audit accept it | Red |
| 16 | Record without `state_version` | Gate and audit refuse and mention recreating the worktree | Red |

### Audit

| # | Test | Expected | Now |
|---|---|---|---|
| 17 | Audit called from main for a worktree task | Reports the worktree's violations | Red |
| 18 | Main's uncommitted config copied by `worktree create` | Clean | Guard |
| 19 | Weakened config staged, then the working copy restored | `forbidden` | Red |
| 20 | Delegate edits a sibling's spec in the worktree | `out_of_scope` | Red |
| 21 | Sibling spec uncommitted in the main tree, no worktree | `allowlisted` | Guard |

### Delta specs

| # | Test | Expected | Now |
|---|---|---|---|
| 22 | Delta Touch adds a path outside the original's | Refused; record unchanged | Red |
| 23 | Literal path under an original glob; then a new glob | First passes, second refused | Red |
| 24 | Marker and filename disagree, or a round is skipped | Refused | Red |
| 25 | Revert lists the file from test 1; delete it; audit | Gate passes; audit is clean | Red |
| 26 | Revert lists a forbidden, in-scope or unchanged path | Refused | Red |
| 27 | Revert already done, then the same delta is re-gated | Passes | Red |

### Lifecycle and no worktree

| # | Test | Expected | Now |
|---|---|---|---|
| 28 | Stale record exists, then `worktree create` | Record gone; next gate records the new base | Red |
| 29 | Create refused because the worktree exists | Record unchanged | Guard |
| 30 | `worktree create` given a delta | Refused | Red |
| 31 | No worktree, clean tree, gate a delta | `fix_round`; message mentions a worktree | Red |
| 32 | No worktree, uncommitted round 1, re-gate the original | `clean_baseline`; message mentions a worktree | Red |

### Prose (`tests/conformance.test.mjs`)

| # | Test | Now |
|---|---|---|
| 33 | Run command, skill, reviewer and template all name `<task-id>.fix-<n>.md` | Red |
| 34 | `lanes-run.md` no longer says to audit "from the main tree" | Red |
| 35 | The reviewer rules a delegate commit REJECT | Red |

Write 1–6 first, then the rest by group. The existing test "audit ignores
tampered worktree config" must still pass: `src/auth.ts` stays forbidden, and
the config now appears beside it.

## 12. Out of scope

- KEEP-task checks (1.3), the auto-allow hook (1.5), `worktree remove` (2.1),
  spec commit order (3.1) and resuming runs (3.6). An untracked original spec
  in main can still abort the merge until 3.1 is fixed.
- Protecting `.lanes/state/` from an implementer that can write outside its
  worktree. The Claude failover agent is trusted here, as it is today.
- Changing a task's Touch list mid-task. That is a new task.
