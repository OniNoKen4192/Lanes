---
name: lanes
description: Use when planning or executing work in a project set up with Lanes (a `.lanes/config.json` exists) — assigns KEEP/DELEGATE lanes during planning and routes the emit→implement→review pipeline.
---

# Lanes — cross-model task routing

Lanes routes each task in a plan to the cheapest model that can do it
correctly: the in-session frontier model for planning, review, and
security-critical work (the **KEEP** lane); a configured DELEGATE backend,
subscription-pool priced, for well-bounded implementation work (the
**DELEGATE** lane). It is an add-on to superpowers, not a replacement for
it — Lanes changes what a plan's tasks look like and adds a compile/dispatch
step between planning and execution; it does not touch superpowers' own
brainstorming, TDD, or review loops.

This skill has two jobs: give you the whole pipeline in one screen (Section
A), and hook superpowers `writing-plans` so plans come out of the door
already lane-tagged (Section B — the load-bearing part). Sections C and D
cover what happens after the plan and what has to be true before any of this
applies.

## Section A — the pipeline in one screen

Four stages, one direction, KEEP and DELEGATE never mixing mid-task:

1. **Plan** (superpowers `writing-plans`, hooked by Section B below). You,
   the frontier planner, break the work into tasks and assign each one a
   lane per `${CLAUDE_PLUGIN_ROOT}/templates/ROUTING.md` — the single
   routing authority. Output: an approved plan with every task marked
   `(LANE: KEEP)` or `(LANE: DELEGATE, tier <t>)` and a Task/Lane Map table.
2. **`/lanes-emit <plan>`** (compiler stage). Reads the approved plan,
   re-validates every task's lane against `ROUTING.md` (the plan proposes,
   ROUTING.md decides), and emits one spec file per DELEGATE-routed task into
   the project's `tasks_dir` (`.lanes/config.json`). KEEP-routed tasks get NO
   spec file — nothing about them changes.
3. **`lanes-implementer`** (dispatch-and-verify agent, one invocation per
   spec). Validates the spec, hands it verbatim to the project's configured
   DELEGATE backend, verifies the result itself (scope, acceptance,
   regression, interfaces — never the backend's word alone), and reports
   `IMPLEMENTED` / `IMPLEMENTED_WITH_DEVIATIONS` / `BLOCKED` /
   `BACKEND_FAILURE` / `RATE_LIMITED`.
4. **`lanes-reviewer`** (frontier judgment, KEEP lane). Takes a spec plus an
   `IMPLEMENTED` or `IMPLEMENTED_WITH_DEVIATIONS` report, reruns every
   check itself, and returns exactly one
   verdict: `APPROVE`, `FIX` (with a delta spec), or `REJECT`.

**KEEP tasks never leave the superpowers inner loop.** A KEEP-routed task in
the plan is executed and reviewed exactly the way superpowers already does
it — no spec file, no `lanes-implementer`, no `lanes-reviewer`. Lanes only
ever inserts itself into the DELEGATE-routed tasks' path.

When the project's `.lanes/config.json` declares an `automation.level`
above `"manual"`, the handoffs between these stages run unattended per
the trust ladder — see Section C item 6, `/lanes-run`, and
(at the top rung) `/lanes-highway`.

## Section B — the planning hook (load-bearing)

When writing a plan (superpowers `writing-plans`) in a Lanes project:

After task breakdown, before elaboration, assign every task a lane per
`${CLAUDE_PLUGIN_ROOT}/templates/ROUTING.md`. Record `(LANE: KEEP)` or
`(LANE: DELEGATE, tier <t>)` in each task heading, and put a Task/Lane Map
table (`task | lane | tier | depends-on`) near the top of the plan.

**Elaboration depth is lane-dependent:**

- **KEEP tasks** get full SDD detail, including code.
- **DELEGATE tasks stop at contract depth**: files, real interfaces read off
  the codebase, constraints, behavioral criteria, an acceptance command —
  and **no finished code**. Writing the implementation in the plan spends
  planning-tier tokens on implementation-tier work and defeats delegation;
  the DELEGATE backend is the one that should be spending tokens turning the
  contract into code, not you.

An auth-bearing endpoint routed DELEGATE needs the `ratified:` marker per
ROUTING rule (c) — plus acceptance criteria that test every rejection path —
or it routes KEEP by default.

Reference existing code by pattern name ("the retry-with-backoff pattern in
`src/lib/http.ts`"), never by line number — line references rot between
planning and dispatch, and a DELEGATE task's Interfaces section has to be
real code copied off the current source, not a guess.

If a task's Interfaces section can't be written as real code against the
actual codebase, it isn't DELEGATE-ready — route it KEEP instead of forcing
a contract that doesn't exist yet.

## Section C — after the plan

Once the plan is approved:

1. Run `/lanes-emit <plan>` to compile it: it emits one spec file per
   DELEGATE-routed task into the project's `tasks_dir`, validating each
   task's lane against `ROUTING.md` along the way.
2. **Dispatch order must respect `Depends on`.** Uncommitted specs under
   `tasks_dir` gate and audit fine: `worktree create` copies a task's
   spec into its worktree, and in the main tree the gate allows
   pipeline-owned paths and the audit reports them as `allowlisted`. A
   task worktree exempts only that task's own spec, gated deltas and
   config copy. But a spec or `.lanes/config.json` still uncommitted in
   main makes the APPROVE merge abort (item 3).
3. For each DELEGATE spec, create its isolation worktree first:
   `node "${CLAUDE_PLUGIN_ROOT}/bin/lanes-validate.mjs" worktree create --spec <spec-path>`
   (per-task worktree at `.lanes/worktrees/<task-id>`, branch
   `lanes/<task-id>`, clean at the base commit). The first gate records
   the task's one baseline; every later gate and audit is judged against
   it. Dispatch
   `lanes-implementer` with the spec path AND the worktree path; then
   dispatch `lanes-reviewer` with the spec path, the implementer's
   report, and the SAME worktree path — implementer and reviewer must
   audit the same tree. Append any SPEC_UPDATE to MAIN's copy of the
   original spec only. On APPROVE: commit the work inside the worktree,
   delta files included, then on your working branch
   `git merge refs/heads/lanes/<task-id>` (the full ref: a same-named tag
   would win over the short name), then
   `… worktree remove --task <task-id>`. If the merge fails, run
   `git merge --abort` if one is in progress, park the task (tell the
   human) with git's error, and do NOT run `worktree remove`: the work
   stays committed on `lanes/<task-id>`. On REJECT: the worktree stays
   inspectable; dispose of it with `worktree remove` (add `--force` to
   discard its uncommitted work) when done.

   On FIX, the reviewer's delta follows "Delta specs (FIX rounds)" in
   `${CLAUDE_PLUGIN_ROOT}/templates/TEMPLATE.md`:
   - Write it verbatim to
     `<worktree>/<tasks_dir>/<task-id>.fix-<n>.md` (the `<n>` it
     states), with no copy in main. Don't run `attention` on a delta: its
     Touch is already checked, and `attention` refuses an empty Touch.
   - Before writing it, check that path from inside the worktree
     (`base_sha` is in main's `.lanes/state/<task-id>.json`):

         ls -ld <tasks_dir>/<task-id>.fix-<n>.md
         git cat-file -e <base_sha>:<tasks_dir>/<task-id>.fix-<n>.md

     Write if `ls` finds nothing, or if it shows a regular file (the
     line starts with `-`) and `git cat-file` exits 0: that is an old
     delta, committed under a reused task ID. If anything else is there,
     a link (`l`) included, park the task (tell the human) and write
     nothing.
   - Dispatch the implementer with the delta and the same worktree, then
     the reviewer with the original, the delta, the report and that
     worktree.
   - Never commit between rounds. Never edit or remove a gated delta; a
     correction takes the next number.
   - A gate refusal of `head_moved`, `config_changed` or `spec_changed`
     parks the task: give the human the reason, and leave any git command
     it names to them.

   **FIX rounds need a worktree.** If the task was dispatched without
   one, don't write or gate a delta. Stop and offer the human two
   choices:
   - finish the fix by hand as KEEP work; or
   - set the uncommitted work aside (not the spec), run
     `worktree create` on the original spec, and restart from round 1.

   `worktree create` is how any task starts over, since it clears the old
   record. If the task already has a worktree, first
   `worktree remove --task <task-id> --force` (discards its uncommitted
   work) and delete the `lanes/<task-id>` branch if that kept it.
4. KEEP tasks proceed via normal superpowers execution (no spec, no
   `lanes-implementer`, no `lanes-reviewer` — the usual superpowers
   inner loop and review).
5. Respect `Depends on` ordering throughout: don't dispatch a task whose
   dependency hasn't landed, whichever lane either one is in.

6. **Automation (trust ladder).** All of the above assumes
   `automation.level: "manual"` (or no `automation` block) — every
   handoff is yours. At `"verdicts"`, handle reviewer verdicts
   unattended: APPROVE → commit, merge, remove, as in item 3; FIX →
   item 3's delta steps, up to
   `automation.max_fix_rounds` rounds, then park for the human; REJECT
   → always stop for the human. At `"roundabout"`, run
   `/lanes-run <plan>` instead of stepping through items 1–5 manually —
   it drives the whole Task/Lane Map and parks anything needing a
   human.
   At `"highways"`, `/lanes-highway <feature>` adds the level above
   the roundabout: stream decomposition with one human gate (the stream
   map), unattended per-stream planning via `lanes-stream-planner`,
   concurrent stream execution, and a `highway/integration` branch +
   review document — the working branch is never touched. In any
   unattended walk, a task whose Touch matches a `routing.attention`
   category parks for the human, exactly like security-routed work.
   A task RATE_LIMITED past every backend tier parks too — unless the
   config declares `backend.failover_tiers`, in which case the
   controller re-dispatches the current spec (original or delta) ONCE,
   in the same worktree, to `lanes-claude-implementer`
   (Claude implements it directly, same gate and report contract, with
   a mandatory controller-side audit re-run — see `/lanes-run`'s
   Declared failover section) and marks it
   `implemented-by: claude/<model>` in the ledger.
   At every level: security-routed work never runs unattended,
   and nothing is ever pushed to a remote.

## Section D — prerequisites

Before any of the above applies to a project, all three must hold:

- **superpowers is installed** — Lanes hooks its `writing-plans` skill; it
  does not stand alone.
- **`.lanes/config.json` exists** in the project. If it doesn't, run
  `/lanes-init` first — it inspects the repo and drafts the config (tier
  names, `plans_dir`, `tasks_dir`, security-routed files, and the rest);
  Lanes refuses to route against a project it hasn't been configured for.
- **A DELEGATE backend is configured** (`.lanes/config.json` `backend` and its
  dispatch/reply tools) — without one, every task should stay KEEP, since
  there is nowhere for a DELEGATE-routed task to go.
