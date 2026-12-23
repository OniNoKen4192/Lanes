---
description: >
  Run the roundabout: drive an approved, lane-tagged plan
  end-to-end unattended — emit, dispatch, review, act on verdicts,
  merge — parking anything that needs a human. Requires
  `.lanes/config.json` to declare `automation.level: "roundabout"`.
argument-hint: <path-to-approved-plan>
---

# /lanes-run <plan> — the roundabout

Argument: path to an approved plan carrying a Task/Lane Map. Behavior
spec: `docs/superpowers/specs/2026-07-25-roundabout-automation-design.md`
§3–§5. This command changes who turns the crank — never what the
machinery enforces: scope gate, audit, worktree isolation, and
immutable-spec amendments all apply to every dispatch exactly as always.

## Preconditions (refuse, naming the unmet one)

1. `.lanes/config.json` loads clean and `automation.level` is
   `"roundabout"` or `"highways"`. At `"manual"` or `"verdicts"` refuse —
   the declared trust level IS the authorization to run unattended; do
   not offer to proceed anyway.
2. The plan file exists and contains a Task/Lane Map table
   (`task | lane | tier | depends-on`).

## Procedure

1. **Emit if needed.** If any DELEGATE-routed task in the map lacks its
   spec file in the config's `tasks_dir`, run the `/lanes-emit`
   procedure for the plan first (it re-validates every lane against
   ROUTING.md, as always).
2. **Walk the Task/Lane Map in dependency order, serially** — never
   dispatch a task whose dependency has not landed:
   - **DELEGATE task** → first
     `node "${CLAUDE_PLUGIN_ROOT}/bin/lanes-validate.mjs" attention --spec <spec-path>`;
     any matching category parks the task on arrival, category in the
     reason — attention work never runs unattended. Otherwise the full
     existing cycle:
     `node "${CLAUDE_PLUGIN_ROOT}/bin/lanes-validate.mjs" worktree create --spec <spec-path>`,
     dispatch `lanes-implementer` (spec + worktree path) — a
     RATE_LIMITED report (tier fallback already exhausted every
     configured tier) with `backend.failover_tiers` declared
     non-empty takes the Declared failover section below instead of
     parking — then `lanes-reviewer` (spec + implementer report + the
     SAME worktree path). Append any SPEC_UPDATE to MAIN's copy of the
     original spec only (never the worktree's copy or a delta), then act
     on the verdict:
     - **APPROVE** → commit the work inside the worktree, delta files
       included, then in the main tree, on the working branch,
       `git merge refs/heads/lanes/<task-id>` (the full ref: a same-named
       tag would win over the short name), `worktree remove --task
       <task-id>`, record the merge commit for the run report. If the
       merge fails, run `git merge --abort` if one is in progress, park
       the task with git's error as the reason, and do NOT run `worktree
       remove`: the work stays committed on `lanes/<task-id>`.
     - **FIX** → follow FIX rounds below, up to
       `automation.max_fix_rounds` rounds total; when the cap is
       reached, park the task.
     - **REJECT** → park the task. A REJECT is always a human decision;
       no automation level changes that.
   - **Ordinary KEEP task** → execute it inline yourself via the normal
     superpowers loop (implement, test, commit), exactly as in
     subagent-driven execution.
   - **Security-routed or attention-matched KEEP task** (its Touch
     matches `routing.security_routed` or any `routing.attention`
     category) → park it immediately, naming the list or category.
     Security-routed and attention-matched work never runs unattended.
3. **Park, never halt.** A parked task — and every task downstream of
   it — leaves the roundabout; the walk continues with every task that
   does not depend on it. Park on: reviewer REJECT, FIX rounds
   exhausted, implementer BLOCKED, implementer BACKEND_FAILURE,
   RATE_LIMITED after tier fallback has exhausted every configured
   tier (and `backend.failover_tiers` is empty — otherwise the
   Declared failover section runs first, and only its failure parks),
   security-routed arrival, or attention-category arrival. A parked task's worktree stays in
   place, inspectable — never `worktree remove --force` a parked task.
4. **Run report.** The run ends when nothing dispatchable remains.
   Report two lists: tasks landed (each with its merge commit) and
   tasks parked (each with its reason and, where one exists, its
   worktree path). Append to the pipeline ledger per task as always.

## FIX rounds

The delta's format is "Delta specs (FIX rounds)" in
`${CLAUDE_PLUGIN_ROOT}/templates/TEMPLATE.md`. On a FIX verdict:

1. **Check the cap.** The reviewer names the delta's file; use the `<n>`
   it states. If `<n>` exceeds `automation.max_fix_rounds`, park the
   task and write nothing.
2. **Write the delta** verbatim to
   `<worktree>/<tasks_dir>/<task-id>.fix-<n>.md`, with no copy in main.
   First check that path from inside the worktree (`base_sha` is in
   main's `.lanes/state/<task-id>.json`):

       ls -ld <tasks_dir>/<task-id>.fix-<n>.md
       git cat-file -e <base_sha>:<tasks_dir>/<task-id>.fix-<n>.md

   Write if `ls` finds nothing, or if it shows a regular file (the line
   starts with `-`) and `git cat-file` exits 0: that is an old delta,
   committed under a reused task ID. If anything else is there, a link
   (`l`) included, park the task and write nothing.

   Don't run `attention` on a delta: its Touch is a subset already
   checked, and `attention` refuses an empty Touch.
3. **Dispatch** the implementer with the delta's path
   (worktree-relative) and the same worktree. A RATE_LIMITED report is
   handled as on a first dispatch; BLOCKED and BACKEND_FAILURE park as
   usual. Re-dispatch even if the acceptance command may already pass —
   the implementer judges that.
4. **Review.** Give `lanes-reviewer` the original spec, the delta, the
   report, and the same worktree. Then append any SPEC_UPDATE and act on
   the verdict as above.

Never commit between rounds: every audit is cumulative from the first
gate's baseline, and a task whose HEAD moved can't be re-gated. Never
edit or remove a gated delta — later gates refuse it as `spec_changed`;
a correction takes the next number.

A gate refusal of `head_moved`, `config_changed` or `spec_changed`
(the implementer reports BLOCKED with the gate's reason) parks the task
with that reason. Recovery, including any git command the reason names,
is the human's; don't run it yourself.

## Declared failover (`backend.failover_tiers`)

When `lanes-implementer` reports RATE_LIMITED — every configured
backend tier exhausted — and the config's `backend.failover_tiers` is
non-empty, the task does not park. Spec:
`docs/superpowers/specs/2026-07-26-claude-failover-design.md` §4.

1. **Map the model.** Let `i` be the index of the spec's `Model hint`
   tier in `backend.tiers`; the failover model is
   `failover_tiers[min(i, failover_tiers.length - 1)]` — index for
   index, clamped to the last (cheapest) entry.
2. **Re-dispatch the SAME task** — the current spec (the original, or
   in a FIX round the latest delta), same worktree — to
   `lanes-claude-implementer` via the Agent tool with `model:` set to
   the mapped alias. Partial work stays in place; the gate reports it as
   `carried`. Don't clean up or commit first, and re-dispatch even if the
   acceptance command may already pass. One re-dispatch, not a ladder
   walk: the failover list maps by tier; it is not a retry chain.
3. **Mandatory audit re-run.** On ANY report from
   `lanes-claude-implementer`, run
   `node "${CLAUDE_PLUGIN_ROOT}/bin/lanes-validate.mjs" audit --task <task-id>`
   yourself, from inside the task worktree (`cd <worktree> && …`),
   BEFORE acting on the report. The audit's JSON — not the agent's
   claims — is the changed-file evidence handed to review. When they
   disagree: `out_of_scope`
   entries the report omitted → treat the task as
   IMPLEMENTED_WITH_DEVIATIONS with the audit's findings appended; any
   `forbidden` path or `commits_past_base` entry, or a true
   `branch_changed`, `head_moved`, `spec_modified` or
   `main_config_changed` → park the task immediately, regardless
   of what the report claimed.
4. **Review as always.** `lanes-reviewer` gets the original spec (plus
   the delta in a FIX round), the report, and the same worktree — a diff
   is a diff. A later FIX round on a failover-implemented task follows
   FIX rounds above but dispatches to `lanes-claude-implementer`
   at the same model, not to the backend (the pool is presumed still dry
   for this task). The `automation.max_fix_rounds` cap applies unchanged.
5. **No third fallback.** If the Agent dispatch itself fails
   (Claude-side capacity or usage failure), park the task with the
   error as the reason.
6. **No dry-state latch.** Record nothing about backend health: the
   NEXT task dispatches to `lanes-implementer` (the backend path)
   exactly as always — if the cap has reset, work flows back to the
   backend by itself; if not, that task's RATE_LIMITED re-routes it
   too. A dry backend costs a few fast-failing calls per task; that is
   the price of having zero failover state to corrupt.
7. **Provenance.** Mark the task `implemented-by: claude/<model>` in
   its ledger entry and in the run report's landed/parked lists.
   Backend-implemented tasks carry no marker.

## Hard rules

- Security-routed and attention-matched work never runs unattended —
  parked on arrival, every time.
- REJECT always stops that task for the human. Never re-dispatch past
  a REJECT.
- Never push to a remote. Merges stay local; publishing is the human's
  decision.
- Never run at `automation.level` below `"roundabout"` — including "just
  this once" at the human's live prompting; the config declaration is
  the only authorization this command accepts.
- Failover never engages when `backend.failover_tiers` is absent or
  empty — parking is the default; the config declaration is the only
  authorization for spending Claude quota on DELEGATE-routed work.
