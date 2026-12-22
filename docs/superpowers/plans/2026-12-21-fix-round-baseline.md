# Fix-Round Baseline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give every Lanes task one baseline, set by its first gate, so FIX rounds and failover work and no later round can hide out-of-scope or weakened-config changes.

**Architecture:** The gate writes a versioned record once and validates every later gate against it. The audit always runs in the recorded tree and compares against the original base and Touch list. Delta specs share the task's ID and are appended to the record by hash. Prose then teaches the controllers and agents the new flow.

**Tech Stack:** Node ≥ 22, ES modules, `node:test`, git. No dependencies.

**Spec:** `docs/superpowers/specs/2026-12-21-fix-round-baseline-design.md` (read it alongside this plan; § references point there)

## Global Constraints

- Zero dependencies. All validator code stays in `bin/lanes-validate.mjs`; tests spawn it and never import it.
- Fail closed: every refusal is JSON on stdout with exit 2. A refusal never changes the record.
- Gate refusals use `gateFail(check, reason, details)`. Audit refusals keep the shape `{task, verdict: "violations", error}`.
- Record location: main repo's `.lanes/state/<task-id>.json`, with `state_version: 2`.
- All spec and config hashes read CRLF as LF.
- Delta path: `<tasks_dir>/<task-id>.fix-<n>.md`, `n` ≥ 1. Task ID is the original's. Marker: `- **Fix round**: <n>`.
- Must pass on Windows, Linux and macOS. Compare tree paths by `fs.realpathSync.native`, case-folded on win32 only.
- Work on a branch, not `main`. Never push. The version bump and release are not part of this plan.
- Don't commit `HelloWorld.txt`, `resume.md` or `docs/reviews/`.

## Review Focus

1. **Windows leaves an empty folder where the worktree was:** the audit must fail, not silently audit main. (Task 2)
2. **The delegate deletes the original spec or the config:** reported as a violation, not a crash. (Task 2)
3. **The session itself runs in the user's own linked worktree:** first dispatch works; a delta is refused with `fix_round`. (Task 3)
4. **A delta writes a Touch path with backslashes or different case:** accepted as the same path. (Task 3)
5. **`t2` finds `T2`'s record on a case-insensitive disk:** refused, never shared. (Task 1)

## Running tests

Focused: `node --test --test-name-pattern="^5:" tests/baseline.test.mjs`

**Full check** (used below by that name). Files are independent, so run them at once:

```bash
pids=(); node bin/lanes-validate.mjs selftest & pids+=($!)
for f in tests/*.test.mjs; do node --test "$f" & pids+=($!); done
rc=0; for p in "${pids[@]}"; do wait "$p" || rc=1; done; echo "rc=$rc"
```

Expected: `rc=0`. Tests marked `todo` may fail without affecting this.

## Files

| File | Responsibility | Task |
|---|---|---|
| `tests/baseline.test.mjs` (new) | Spec tests 1–32 and the Review Focus tests | 1–5 |
| `bin/lanes-validate.mjs` | Record, gate, audit, deltas, create | 1–5 |
| `templates/TEMPLATE.md`, `agents/*.md` | Delta format and agent rules | 6 |
| `commands/*.md`, `skills/lanes/SKILL.md`, `docs/USER-GUIDE.md` | Controller flow and user docs | 7 |
| `tests/conformance.test.mjs` | Spec tests 33–35 | 6–7 |

---

### Task 1: Baseline record and re-gate

**Files:**
- Create: `tests/baseline.test.mjs`
- Modify: `bin/lanes-validate.mjs` (`sha256` and `mainRepoRoot` area, `runGate`, the state-loading part of `runAudit`)

**Interfaces:**
- Produces, in `bin/lanes-validate.mjs`:
  - `eolHash(text: string): string` — SHA-256 with CRLF read as LF. Replaces `sha256` for every spec and config hash, in gate and audit.
  - `statePathFor(taskId): string`
  - `readBaseline(taskId): object | null` — `null` if absent; throws `Error` if unreadable, not version 2, or its `task` isn't exactly `taskId`. The message contains `recreate the worktree` and both commands: `worktree remove --task <id>` and `worktree create --spec <path>`.
  - `treeRootRel(root): string` — relative to the main repo root, forward slashes, `.` for main.
  - `isOwnWorktree(root, taskId): boolean`
  - `treeConfigMatches(root, sha): boolean` — false if the file is missing, not a regular file (`lstat`), or differs.
  - `mainConfigSha(): string`
  - `originalSpecDrift(state, root): boolean` — compares the body in `root` (missing counts as drift) and in main (only if present).
  - `ownAllowlist(state): string[]` — `[state.spec_path, ".lanes/config.json", ...state.fix_rounds.map(r => r.path)]`
- Produces, in the test file: `setup`, `deltaSpec`, `passes`, `refuses`, used by Tasks 2–5.

- [ ] **Step 1: Create `tests/baseline.test.mjs` with the six required scenarios**

These were run against 3.5.0: all six fail for the intended reason, and `todo` keeps the suite green until the task that owns each one.

```js
// One baseline per task: re-gates, FIX rounds, failover, cumulative audit.
// Spec: docs/superpowers/specs/2026-12-21-fix-round-baseline-design.md
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { makeFixtureRepo, validate, FIXTURE_SPEC } from "./helpers.mjs";

const SPEC = "docs/tasks/T2.md";
const T2_SPEC = FIXTURE_SPEC.replace("**Task ID**: T1", "**Task ID**: T2");
const rows = (paths) => paths.map((p) => `| \`${p}\` | modify | fix |`).join("\n");

function deltaSpec(n, { touch = ["src/lib/thing.js"], revert = [] } = {}) {
  const table = "| Path | Action | Notes |\n|------|--------|-------|\n";
  return `# TASK: fixture fix ${n}\n## Meta\n- **Task ID**: T2\n- **Fix round**: ${n}\n`
    + `- **Depends on**: none\n- **Model hint**: beta\n\n## Files\n\n### Touch\n${table}${rows(touch)}\n`
    + (revert.length ? `\n### Revert\n${table}${rows(revert)}\n` : "");
}

// T2 with a worktree, gated once unless gate:false. before(fx) runs
// ahead of `worktree create`; every path argument is tree-relative.
function setup(t, { spec = T2_SPEC, gate = true, before } = {}) {
  const fx = makeFixtureRepo();
  t.after(() => fx.cleanup());
  const main = fx.dir;
  const wt = path.join(main, ".lanes", "worktrees", "T2");
  fs.writeFileSync(path.join(main, SPEC), spec);
  before?.(fx);
  const created = validate(main, "worktree", "create", "--spec", SPEC);
  assert.equal(created.status, 0, created.stdout);
  const h = {
    fx, main, wt,
    git: (...a) => execFileSync("git", ["-C", wt, ...a], { encoding: "utf8" }).trimEnd(),
    write: (rel, text, root = wt) => fs.writeFileSync(path.join(root, rel), text),
    append: (rel, text, root = wt) => fs.appendFileSync(path.join(root, rel), text),
    gate: (rel = SPEC, root = wt) => validate(root, "gate", "--spec", rel),
    audit: (root = wt) => validate(root, "audit", "--task", "T2"),
    delta: (n, opts) => {
      h.write(`docs/tasks/T2.fix-${n}.md`, deltaSpec(n, opts));
      return h.gate(`docs/tasks/T2.fix-${n}.md`);
    },
    recordText: () => fs.readFileSync(path.join(main, ".lanes", "state", "T2.json"), "utf8"),
    record: () => JSON.parse(h.recordText()),
    weakenConfig: (root = wt) => {
      const p = path.join(root, ".lanes", "config.json");
      const c = JSON.parse(fs.readFileSync(p, "utf8"));
      c.routing.security_routed = [];
      fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n");
    },
  };
  if (gate) assert.equal(h.gate().status, 0);
  return h;
}

const passes = (r) => assert.equal(r.status, 0, r.stdout + r.stderr);
const refuses = (r, check) => {
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.equal(r.json.check, check);
};

test("1: round 1 out-of-scope file is still flagged in round 2", { todo: "delta specs" }, (t) => {
  const h = setup(t);
  const base = h.record().base_sha;
  h.write("src/extra.js", "x\n");
  passes(h.delta(1));
  h.append("src/lib/thing.js", "// fix\n");
  const a = h.audit();
  assert.equal(a.status, 2);
  assert.deepEqual(a.json.out_of_scope, ["src/extra.js"]);
  assert.deepEqual(a.json.in_scope, ["src/lib/thing.js"]);
  assert.equal(h.record().base_sha, base);
});

test("2: delegate-edited original Touch table is refused", { todo: "delta specs" }, (t) => {
  const h = setup(t);
  const touch = h.record().touch;
  h.write("src/extra.js", "x\n");
  h.write(SPEC, T2_SPEC.replace("| `src/lib/thing.js`", "| `src/extra.js` | create | mine |\n| `src/lib/thing.js`"));
  const a = h.audit();
  assert.equal(a.json.spec_modified, true);
  assert.deepEqual(a.json.out_of_scope, ["src/extra.js"]);
  refuses(h.gate(), "spec_changed");
  refuses(h.delta(1), "spec_changed");
  assert.deepEqual(h.record().touch, touch);
});

test("3: delegate-edited delta Touch table is refused", { todo: "delta specs" }, (t) => {
  const h = setup(t);
  h.append("src/lib/thing.js", "// round 1\n");
  passes(h.delta(1));
  h.write("docs/tasks/T2.fix-1.md", deltaSpec(1, { touch: ["src/lib/thing.js", "src/lib/thing.test.js"] }));
  const a = h.audit();
  assert.equal(a.status, 2);
  assert.equal(a.json.spec_modified, true);
  refuses(h.gate("docs/tasks/T2.fix-1.md"), "spec");
});

test("4: weakened worktree config is forbidden and blocks re-gating", { todo: "audit" }, (t) => {
  const h = setup(t);
  h.weakenConfig();
  const a = h.audit();
  assert.equal(a.status, 2);
  assert.deepEqual(a.json.forbidden.map((f) => [f.path, f.list]), [[".lanes/config.json", "enforcement_config"]]);
  assert.ok(!a.json.allowlisted.includes(".lanes/config.json"));
  refuses(h.gate(), "config_changed");
});

test("5: failover re-gates onto partial in-scope work", { todo: "re-gate" }, (t) => {
  const h = setup(t);
  h.append("src/lib/thing.js", "// partial\n");
  const g = h.gate();
  passes(g);
  assert.equal(g.json.regate, true);
  assert.equal(g.json.fix_round, 0);
  assert.deepEqual(g.json.carried, ["src/lib/thing.js"]);
  assert.equal(h.audit().json.verdict, "clean");
});

test("6: failover carries an out-of-scope file into the audit", { todo: "re-gate" }, (t) => {
  const h = setup(t);
  h.write("src/extra.js", "x\n");
  const g = h.gate();
  passes(g);
  assert.deepEqual(g.json.carried, ["src/extra.js"]);
  assert.deepEqual(h.audit().json.out_of_scope, ["src/extra.js"]);
});
```

- [ ] **Step 2: Run them**

Run: `node --test tests/baseline.test.mjs`
Expected: exit 0, `todo 6`, and each of the six reported `not ok ... # TODO`.

- [ ] **Step 3: Remove the `todo` option from tests 5 and 6, and add these**

```js
test("7: first gate records every baseline field", (t) => {
  const h = setup(t);
  const r = h.record();
  assert.deepEqual(Object.keys(r).sort(), ["base_sha", "config_sha256", "dispatched_at", "fix_rounds", "root",
    "spec_appendix_sha256", "spec_path", "spec_sha256", "state_version", "task", "touch"]);
  assert.equal(r.state_version, 2);
  assert.equal(r.root, ".lanes/worktrees/T2");
  assert.deepEqual(r.fix_rounds, []);
});

test("8: gating twice leaves the record byte-identical", (t) => {
  const h = setup(t);
  const before = h.recordText();
  passes(h.gate());
  assert.equal(h.recordText(), before);
});

test("9: a moved HEAD is refused and the record survives", (t) => {
  const h = setup(t);
  const before = h.recordText();
  h.write("src/extra.js", "x\n");
  h.git("add", "-A"); h.git("commit", "-qm", "round 1");
  const g = h.gate();
  refuses(g, "head_moved");
  assert.ok(g.json.reason.includes(`git reset --soft ${h.record().base_sha}`));
  assert.equal(h.recordText(), before);
});

test("10: soft reset recovers a moved HEAD", (t) => {
  const h = setup(t);
  h.write("src/extra.js", "x\n");
  h.git("add", "-A"); h.git("commit", "-qm", "round 1");
  h.git("reset", "--soft", h.record().base_sha);
  passes(h.gate());
  assert.deepEqual(h.audit().json.out_of_scope, ["src/extra.js"]);
});

test("11a: main config change blocks re-gating", (t) => {
  const h = setup(t);
  h.weakenConfig(h.main);
  refuses(h.gate(), "config_changed");
});

test("12: main's copy of the original spec changing blocks re-gating", (t) => {
  const h = setup(t);
  h.append(SPEC, "\nedited\n", h.main);
  refuses(h.gate(), "spec_changed");
});

test("13: an amendment in main does not block carried work", (t) => {
  const h = setup(t);
  h.append("src/lib/thing.js", "// round 1\n");
  h.append(SPEC, "\n## Amendments\n\n### A1\n- **Deviation**: x\n", h.main);
  passes(h.gate());
});

test("14: a dirty worktree with no record is refused", (t) => {
  const h = setup(t, { gate: false });
  h.append("src/lib/thing.js", "// early\n");
  refuses(h.gate(), "clean_baseline");
});

test("15: CRLF-only differences are not changes", (t) => {
  const h = setup(t);
  for (const rel of [SPEC, ".lanes/config.json"]) {
    h.write(rel, fs.readFileSync(path.join(h.wt, rel), "utf8").replaceAll("\r\n", "\n").replaceAll("\n", "\r\n"));
  }
  passes(h.audit()); // before re-gating, so nothing can refresh the record
  passes(h.gate());
});

test("16: a record without state_version is refused by gate and audit", (t) => {
  const h = setup(t);
  const { state_version, ...old } = h.record();
  h.write(".lanes/state/T2.json", JSON.stringify(old), h.main);
  for (const r of [h.gate(), h.audit()]) {
    assert.equal(r.status, 2);
    assert.match(r.stdout, /recreate the worktree/);
  }
});

test("16b: a record belonging to another task ID is refused", (t) => {
  const h = setup(t);
  h.write(".lanes/state/T2.json", JSON.stringify({ ...h.record(), task: "t2" }), h.main);
  refuses(h.gate(), "baseline_record");
  assert.equal(h.audit().status, 2);
});

test("first gate refuses a worktree config that differs from main", (t) => {
  const h = setup(t, { gate: false });
  h.weakenConfig();
  refuses(h.gate(), "config_changed");
});

test("first gate in a worktree refuses an uncommitted sibling spec", (t) => {
  const h = setup(t, { gate: false });
  h.append("docs/tasks/T1.md", "\nx\n");
  refuses(h.gate(), "clean_baseline");
});

test("re-gating from a different tree is refused", (t) => {
  const h = setup(t);
  refuses(h.gate(SPEC, h.main), "baseline_root");
});

test("32: without a worktree, carried work is refused and the message says why", (t) => {
  const h = setup(t, { gate: false });
  passes(h.gate("docs/tasks/T1.md", h.main));
  passes(h.gate("docs/tasks/T1.md", h.main));
  h.append("src/lib/thing.js", "// round 1\n", h.main);
  const g = h.gate("docs/tasks/T1.md", h.main);
  refuses(g, "clean_baseline");
  assert.match(g.json.reason, /worktree create/);
});
```

- [ ] **Step 4: Run and confirm failures**

Run: `node --test tests/baseline.test.mjs`
Expected: failures in the new and un-`todo`ed tests. Test 14 passes already (guard).

- [ ] **Step 5: Implement the record and re-gate in `runGate`**

Order, after today's spec parsing and `keep` check:

1. `readBaseline`; a throw becomes `gateFail("baseline_record", message)`.
2. Record exists: apply §4.2 in its listed order, with its `check` names. The submitted spec must be `spec_path`; anything else is `spec`. (Task 3 adds deltas.)
3. No record: if the tree isn't main, require `treeConfigMatches(root, mainConfigSha())`, else `config_changed`.
4. Uncommitted paths: in the own worktree, first gate allows only `spec_path` and `.lanes/config.json`; a re-gate allows anything. Elsewhere today's allowlist applies, and on a re-gate the reason also says FIX rounds need a worktree and names `worktree create --spec <path>`.
5. Today's path and security checks, unchanged.
6. First gate only: write with `{ flag: "wx" }`. A re-gate of the original writes nothing.

Success output: `{ ok, task, base_sha, state_path, regate, fix_round: 0, carried }`. `base_sha` comes from the record. `carried` is the sorted uncommitted paths minus `ownAllowlist`, and `[]` outside the own worktree.

The `head_moved` reason contains `git reset --soft <base_sha>` and says a human runs it.

In `runAudit`, load the record with `readBaseline`, reporting a throw as `error`. Keep the "no baseline state" message for `null`, and drop the obsolete "re-run gate" touch-snapshot branch.

- [ ] **Step 6: Run the full check**

Expected: `rc=0`; tests 1–4 are the only remaining `todo`s.

- [ ] **Step 7: Commit**

```bash
git add tests/baseline.test.mjs bin/lanes-validate.mjs docs/superpowers/specs/2026-12-21-fix-round-baseline-design.md docs/superpowers/plans/2026-12-21-fix-round-baseline.md
git commit -m "feat(gate): one immutable baseline per task; re-gate carries work"
```

---

### Task 2: Cumulative audit in the right tree

**Files:**
- Modify: `bin/lanes-validate.mjs` (`runAudit`)
- Test: `tests/baseline.test.mjs`

**Interfaces:**
- Consumes: everything Task 1 produces.
- Produces:
  - `enterBaselineRoot(state): string` — changes into the recorded root and returns it; throws if it is missing or `git rev-parse --show-toplevel` there is a different directory.
  - `buildAuditReport(state, config): object` — today's report fields plus `main_config_changed: boolean`, including `verdict`. Assumes the cwd is the recorded root. Task 4 reuses it.

- [ ] **Step 1: Remove `todo` from test 4 and add these**

```js
test("11b: audit reports a main config change", (t) => {
  const h = setup(t);
  h.weakenConfig(h.main);
  const a = h.audit();
  assert.equal(a.status, 2);
  assert.equal(a.json.main_config_changed, true);
});

test("17: audit from main reports the worktree's violations", (t) => {
  const h = setup(t);
  h.append("src/auth.ts", "// x\n");
  const a = h.audit(h.main);
  assert.equal(a.status, 2);
  assert.deepEqual(a.json.forbidden.map((f) => f.path), ["src/auth.ts"]);
});

test("17b: audit fails when only an empty folder remains", (t) => {
  const h = setup(t);
  execFileSync("git", ["-C", h.main, "worktree", "remove", "--force", h.wt]);
  fs.mkdirSync(h.wt, { recursive: true });
  const a = h.audit(h.main);
  assert.equal(a.status, 2);
  assert.match(a.json.error, /worktree/);
});

test("18: main's uncommitted config copied by create audits clean", (t) => {
  const h = setup(t, { before: (fx) => {
    const p = path.join(fx.dir, ".lanes", "config.json");
    const c = JSON.parse(fs.readFileSync(p, "utf8"));
    c.automation = { level: "verdicts" };
    fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n");
  } });
  const a = h.audit();
  passes(a);
  assert.ok(a.json.allowlisted.includes(".lanes/config.json"));
});

test("19: a weakened config hidden in the index is forbidden", (t) => {
  const h = setup(t);
  const original = fs.readFileSync(path.join(h.wt, ".lanes/config.json"));
  h.weakenConfig();
  h.git("add", ".lanes/config.json");
  h.write(".lanes/config.json", original);
  assert.deepEqual(h.audit().json.forbidden.map((f) => f.list), ["enforcement_config"]);
});

test("20: a sibling spec edited in the worktree is out of scope", (t) => {
  const h = setup(t);
  h.append("docs/tasks/T1.md", "\nx\n");
  assert.deepEqual(h.audit().json.out_of_scope, ["docs/tasks/T1.md"]);
});

test("21: a sibling spec in main stays allowlisted without a worktree", (t) => {
  const h = setup(t, { gate: false });
  passes(h.gate("docs/tasks/T1.md", h.main));
  const a = validate(h.main, "audit", "--task", "T1");
  passes(a);
  assert.ok(a.json.allowlisted.includes(SPEC));
});

test("deleting the original spec is spec_modified, not a crash", (t) => {
  const h = setup(t);
  fs.rmSync(path.join(h.wt, SPEC));
  const a = h.audit();
  assert.equal(a.status, 2);
  assert.equal(a.json.spec_modified, true);
});

test("deleting the worktree config is forbidden", (t) => {
  const h = setup(t);
  fs.rmSync(path.join(h.wt, ".lanes/config.json"));
  assert.deepEqual(h.audit().json.forbidden.map((f) => f.list), ["enforcement_config"]);
});
```

- [ ] **Step 2: Run and confirm failures**

Run: `node --test tests/baseline.test.mjs`
Expected: 4, 11b, 17, 17b, 19, 20 and both deletion tests fail. 18 and 21 pass already (guards).

- [ ] **Step 3: Implement**

- `runAudit` loads the record, calls `enterBaselineRoot`, builds the report, prints it and exits as today.
- Config check first. Add exactly one `{ path: ".lanes/config.json", list: "enforcement_config", pattern: ".lanes/config.json" }` to `forbidden`, and leave the path out of every other list, if either is true:
  - `!treeConfigMatches(root, state.config_sha256)`
  - the staged blob (`git show :.lanes/config.json`) hashes to neither `config_sha256` nor the blob at `base_sha`. Missing from the index is a violation only if it exists at `base_sha`.
- `spec_modified` is `originalSpecDrift(state, root)`. A missing spec gives `spec_appendix_modified: false`.
- Allowlist: `ownAllowlist(state)` in the own worktree, today's list elsewhere.
- `main_config_changed` also makes the verdict `violations`.

- [ ] **Step 4: Run the full check**

Expected: `rc=0`; tests 1–3 are the only `todo`s. "audit ignores tampered worktree config" still passes.

- [ ] **Step 5: Commit**

```bash
git add tests/baseline.test.mjs bin/lanes-validate.mjs
git commit -m "feat(audit): cumulative, runs in the recorded tree, config changes forbidden"
```

---

### Task 3: Delta specs

**Files:**
- Modify: `bin/lanes-validate.mjs` (`parseSpec`, `runGate`, `buildAuditReport`)
- Test: `tests/baseline.test.mjs`

**Interfaces:**
- Consumes: Task 1 helpers; `buildAuditReport`.
- Produces:
  - `parseSpec(text)` also returns `fixRound: string | undefined` (raw text after `**Fix round**:`) and `revert: string[]` (the `### Revert` table, parsed like Touch).
  - `isDeltaSpec(spec, specPath): boolean` — has the marker, or its basename is `<taskId>.fix-<digits>.md`.
  - `touchSubsetError(deltaTouch: string[], originalTouch: string[]): string | null` — the first entry that isn't allowed.
  - `fix_rounds` entries: `{ round: number, path, sha256, gated_at }`, where `sha256` is `eolHash` of the whole file.

- [ ] **Step 1: Remove `todo` from tests 1–3 and add these**

```js
test("22: delta Touch outside the original is refused", (t) => {
  const h = setup(t);
  const before = h.recordText();
  refuses(h.delta(1, { touch: ["src/other.js"] }), "spec");
  assert.equal(h.recordText(), before);
});

test("23: a literal under an original glob passes; a new glob does not", (t) => {
  const h = setup(t, { spec: T2_SPEC.replace("src/lib/thing.js", "src/lib/**") });
  refuses(h.delta(1, { touch: ["src/lib/*.js"] }), "spec");
  passes(h.delta(1, { touch: ["src/lib/new.js"] }));
});

test("23b: backslashes and case differences are the same path", (t) => {
  const h = setup(t);
  passes(h.delta(1, { touch: ["SRC\\lib\\Thing.js"] }));
});

test("24: marker, filename and round order must agree", (t) => {
  const h = setup(t);
  refuses(h.delta(2), "spec"); // skips round 1
  h.write("docs/tasks/T2.fix-1.md", deltaSpec(2));
  refuses(h.gate("docs/tasks/T2.fix-1.md"), "spec");
  h.write("docs/tasks/T2.fix-1.md", deltaSpec(1).replace("- **Fix round**: 1\n", ""));
  refuses(h.gate("docs/tasks/T2.fix-1.md"), "spec");
  h.write("docs/T2.fix-1.md", deltaSpec(1));
  refuses(h.gate("docs/T2.fix-1.md"), "spec");
});

test("rounds append in order and repeat gates add nothing", (t) => {
  const h = setup(t);
  const g = h.delta(1);
  passes(g);
  assert.equal(g.json.fix_round, 1);
  passes(h.gate("docs/tasks/T2.fix-1.md"));
  passes(h.delta(2));
  assert.deepEqual(h.record().fix_rounds.map((r) => r.round), [1, 2]);
  refuses(h.gate("docs/tasks/T2.fix-1.md"), "spec"); // superseded
  passes(h.audit());
});

test("a delta cannot be a task's first gate", (t) => {
  const h = setup(t, { gate: false });
  refuses(h.delta(1), "spec");
});

test("31: a delta without a worktree is refused, even on a clean tree", (t) => {
  const h = setup(t, { gate: false });
  passes(h.gate("docs/tasks/T1.md", h.main));
  h.write("docs/tasks/T1.fix-1.md", deltaSpec(1).replace("**: T2", "**: T1"), h.main);
  const g = h.gate("docs/tasks/T1.fix-1.md", h.main);
  refuses(g, "fix_round");
  assert.match(g.json.reason, /worktree create/);
});

test("31b: the user's own linked worktree gates once but takes no deltas", (t) => {
  const h = setup(t, { gate: false });
  const own = path.join(h.main, ".worktrees", "session"); // not under .lanes/worktrees: those gate only their own task
  execFileSync("git", ["-C", h.main, "worktree", "add", "-q", "-b", "session", own]);
  passes(h.gate("docs/tasks/T1.md", own));
  h.write("docs/tasks/T1.fix-1.md", deltaSpec(1).replace("**: T2", "**: T1"), own);
  refuses(h.gate("docs/tasks/T1.fix-1.md", own), "fix_round");
});
```

- [ ] **Step 2: Run and confirm failures**

Run: `node --test tests/baseline.test.mjs`
Expected: failures in 1, 3, 23, 23b, 31, 31b, the rounds test and the first-gate test. Tests 2, 22 and 24 may already pass, because Task 1 refuses every spec except the original.

- [ ] **Step 3: Implement**

- In `runGate`, a delta outside the own worktree is refused as `fix_round` before any baseline check. A delta with no record is refused as `spec`.
- Replace Task 1's "must be `spec_path`" rule: a delta is checked after the original-spec check. Its marker must match `/^[1-9]\d*$/`, its normalized path must equal `<tasks_dir>/<taskId>.fix-<n>.md`, and `n` is either `fix_rounds.length + 1` or the latest round with the same hash.
- Touch rule: after `normalizePath`, an entry passes if it equals an original entry (case-insensitive), or has no `*` or `?` and `matchAny(originalTouch, entry)` hits.
- Append a new round only after every other check passes: write `<record>.tmp`, then rename. Copy all other fields unchanged.
- `carried` excludes the delta being gated.
- Audit: `spec_modified` is also true if any `fix_rounds` path is missing or its hash differs.

- [ ] **Step 4: Run the full check**

Expected: `rc=0`, `todo 0`.

- [ ] **Step 5: Commit**

```bash
git add tests/baseline.test.mjs bin/lanes-validate.mjs
git commit -m "feat(gate): delta specs with subset Touch and recorded rounds"
```

---

### Task 4: Revert table

**Files:**
- Modify: `bin/lanes-validate.mjs` (`runGate`)
- Test: `tests/baseline.test.mjs`

**Interfaces:**
- Consumes: `spec.revert` (Task 3), `buildAuditReport(state, config)` (Task 2).

- [ ] **Step 1: Write the failing tests**

```js
test("25: reverting an out-of-scope file clears it", (t) => {
  const h = setup(t);
  h.write("src/extra.js", "x\n");
  passes(h.delta(1, { touch: [], revert: ["src/extra.js"] }));
  assert.deepEqual(h.audit().json.out_of_scope, ["src/extra.js"]); // no scope granted
  fs.rmSync(path.join(h.wt, "src/extra.js"));
  passes(h.audit());
});

test("26: Revert refuses forbidden, in-scope and unchanged paths", (t) => {
  const h = setup(t);
  h.append("src/auth.ts", "// x\n");
  h.append("src/lib/thing.js", "// x\n");
  for (const p of ["src/auth.ts", "src/lib/thing.js", "package.json"]) {
    refuses(h.delta(1, { revert: [p] }), "spec");
  }
  assert.deepEqual(h.record().fix_rounds, []);
});

test("27: re-gating a delta whose revert is done still passes", (t) => {
  const h = setup(t);
  h.write("src/extra.js", "x\n");
  passes(h.delta(1, { touch: [], revert: ["src/extra.js"] }));
  fs.rmSync(path.join(h.wt, "src/extra.js"));
  passes(h.gate("docs/tasks/T2.fix-1.md"));
});

test("Revert in an original spec is refused", (t) => {
  const h = setup(t, { gate: false, spec: T2_SPEC + "\n### Revert\n| Path | Action | Notes |\n|---|---|---|\n| `src/a.js` | delete | x |\n" });
  refuses(h.gate(), "spec");
});
```

- [ ] **Step 2: Run and confirm failures**

Run: `node --test --test-name-pattern="^(25|26|27|Revert)" tests/baseline.test.mjs`
Expected: all four fail.

- [ ] **Step 3: Implement**

- An empty Touch is allowed only for a delta with a non-empty Revert.
- For a new round only, every normalized Revert path must be in `buildAuditReport(...).out_of_scope`. Skip this on a repeat gate.
- An original spec with a Revert table is refused as `spec`.

- [ ] **Step 4: Run the full check**

Expected: `rc=0`.

- [ ] **Step 5: Commit**

```bash
git add tests/baseline.test.mjs bin/lanes-validate.mjs
git commit -m "feat(gate): delta specs can revert out-of-scope files"
```

---

### Task 5: `worktree create` starts a task over

**Files:**
- Modify: `bin/lanes-validate.mjs` (`runWorktreeCreate`)
- Test: `tests/baseline.test.mjs`

**Interfaces:**
- Consumes: `statePathFor`, `isDeltaSpec`.

- [ ] **Step 1: Write the failing tests**

```js
test("28: create clears a stale record and the next gate uses the new base", (t) => {
  const h = setup(t);
  const old = h.record().base_sha;
  passes(validate(h.main, "worktree", "remove", "--task", "T2", "--force"));
  assert.equal(h.record().base_sha, old); // remove keeps it
  h.write("src/new.js", "x\n", h.main);
  h.fx.commit("main moves on");
  passes(validate(h.main, "worktree", "create", "--spec", SPEC));
  assert.throws(() => h.recordText(), { code: "ENOENT" });
  passes(h.gate());
  assert.equal(h.record().base_sha, h.git("rev-parse", "HEAD"));
  assert.notEqual(h.record().base_sha, old);
});

test("29: a refused create leaves the record alone", (t) => {
  const h = setup(t);
  const before = h.recordText();
  refuses(validate(h.main, "worktree", "create", "--spec", SPEC), "worktree");
  assert.equal(h.recordText(), before);
});

test("30: create refuses a delta spec", (t) => {
  const h = setup(t, { gate: false });
  h.write("docs/tasks/T1.fix-1.md", deltaSpec(1).replace("**: T2", "**: T1"), h.main);
  const r = validate(h.main, "worktree", "create", "--spec", "docs/tasks/T1.fix-1.md");
  refuses(r, "worktree");
  assert.match(r.json.reason, /delta/);
});
```

- [ ] **Step 2: Run and confirm failures**

Run: `node --test --test-name-pattern="^(28|29|30):" tests/baseline.test.mjs`
Expected: 28 and 30 fail; 29 passes already (guard).

- [ ] **Step 3: Implement**

- Refuse a delta right after the task ID check.
- After `resolveBase` succeeds and before `git worktree add`, delete `statePathFor(taskId)`. Absent is fine; any other failure is `wtFail`.

- [ ] **Step 4: Run the full check**

Expected: `rc=0`.

- [ ] **Step 5: Commit**

```bash
git add tests/baseline.test.mjs bin/lanes-validate.mjs
git commit -m "feat(worktree): create clears the task's stale baseline"
```

---

### Task 6: Template and agents

**Files:**
- Modify: `templates/TEMPLATE.md`, `agents/lanes-reviewer.md`, `agents/lanes-implementer.md`, `agents/lanes-claude-implementer.md`
- Test: `tests/conformance.test.mjs`

**Interfaces:**
- Consumes: gate output `regate`, `fix_round`, `carried`; audit field `main_config_changed` and list `enforcement_config`.
- Produces: the TEMPLATE.md heading `## Delta specs (FIX rounds)`, which Task 7 cites.

- [ ] **Step 1: Write the failing tests**

```js
test("fix rounds: template and agents share the delta contract", () => {
  const template = read("templates/TEMPLATE.md");
  assert.ok(template.includes("## Delta specs (FIX rounds)"));
  assert.ok(template.includes("- **Fix round**: <n>"));
  for (const f of ["templates/TEMPLATE.md", "agents/lanes-reviewer.md", "agents/lanes-implementer.md", "agents/lanes-claude-implementer.md"]) {
    assert.ok(read(f).includes("<task-id>.fix-<n>.md"), `${f} should name the delta file`);
    assert.ok(read(f).includes("### Revert"), `${f} should cover Revert`);
  }
  assert.ok(read("agents/lanes-claude-implementer.md").includes("`carried`"));
});

test("fix rounds: a delegate commit is a REJECT", () => {
  const reviewer = read("agents/lanes-reviewer.md");
  assert.ok(!reviewer.includes("automatic FIX at minimum"));
  assert.match(reviewer, /delegate commit is an automatic\s+REJECT/);
  for (const term of ["enforcement_config", "main_config_changed"]) assert.ok(reviewer.includes(term));
});
```

- [ ] **Step 2: Run and confirm both fail**

Run: `node --test --test-name-pattern="^fix rounds" tests/conformance.test.mjs`

- [ ] **Step 3: Edit `templates/TEMPLATE.md`**

After the Amendments section, add `## Delta specs (FIX rounds)`. Use a three-backtick example: the four-backtick block must stay unique. State:
- path, unchanged Task ID, `- **Fix round**: <n>`, `Depends on: none`
- the Touch subset rule (§5.1 item 4)
- `### Revert`, same columns as Touch: only currently out-of-scope paths, restored to `base_sha`; Touch may then be empty
- a gated delta is never edited; a correction is the next number and counts toward the cap

- [ ] **Step 4: Edit `agents/lanes-reviewer.md`**

- Input: in a FIX round, receive the original spec and the latest delta. Review the cumulative diff against the original; rerun both acceptance commands.
- Phase 2 item 1: "A delegate commit is an automatic REJECT", because a task whose HEAD moved can't be re-gated.
- Phase 2: `forbidden` with `enforcement_config` is a REJECT for config tampering. `main_config_changed` or main-copy spec drift is an operator change: REJECT, and say so rather than blaming the delegate.
- Item 5: accepted amendments live in main only, so the worktree's appendix must still match what was dispatched.
- Phase 5 FIX: emit the delta in the template's format, naming its file. Out-of-scope files go under `### Revert`. For a revert-only delta, the acceptance command checks the restored state, such as `git diff --exit-code <base_sha> -- <path>` or a test that a created file is gone.

- [ ] **Step 5: Edit both implementer agents**

- Input: the spec may be a delta, `<tasks_dir>/<task-id>.fix-<n>.md`. Gate that file; audit with its Task ID, which is the original's.
- Audit results are cumulative, so earlier rounds' violations still count as deviations.
- Red-check: when the gate returned `regate: true` and `fix_round: 0`, an acceptance command that already passes is not a blocker. A new delta's must still fail first.
- Touch may be empty only when `### Revert` is not.
- `lanes-implementer.md` dispatch prompt: replace "Do not modify any file not listed under "Touch"." with:

  > Do not modify any file not listed under "Touch", except to restore files listed under "### Revert" to their state at the base commit: use `git show <base_sha>:<path>` for the original content, or delete the file if it did not exist there.

  The reviewer writes the real `base_sha` into the delta's Revert notes, since the delegate can't read the record.
- `lanes-claude-implementer.md`: the same Revert exception, including in Hard Rules. When `carried` is non-empty, read that diff before writing, and report out-of-scope files left by the earlier attempt rather than removing them, unless they are under Revert.

- [ ] **Step 6: Run the full check**

Expected: `rc=0`, including the existing failover-agent and template-shape tests.

- [ ] **Step 7: Commit**

```bash
git add templates/TEMPLATE.md agents/lanes-reviewer.md agents/lanes-implementer.md agents/lanes-claude-implementer.md tests/conformance.test.mjs
git commit -m "docs(agents): delta spec contract, Revert, commits are REJECT"
```

---

### Task 7: Controllers and user docs

**Files:**
- Modify: `commands/lanes-run.md`, `commands/lanes-highway.md`, `commands/lanes-config.md`, `skills/lanes/SKILL.md`, `docs/USER-GUIDE.md`
- Test: `tests/conformance.test.mjs`

**Interfaces:**
- Consumes: TEMPLATE.md's `## Delta specs (FIX rounds)`.

- [ ] **Step 1: Write the failing tests**

```js
test("fix rounds: controllers write deltas into the worktree", () => {
  for (const f of ["commands/lanes-run.md", "skills/lanes/SKILL.md", "docs/USER-GUIDE.md"]) {
    assert.ok(read(f).includes("<task-id>.fix-<n>.md"), `${f} should name the delta file`);
  }
  assert.ok(read("skills/lanes/SKILL.md").includes("FIX rounds need a worktree"));
});

test("fix rounds: failover audits the task worktree", () => {
  const run = read("commands/lanes-run.md");
  assert.ok(!/from the main tree/.test(run));
  assert.ok(run.includes("from inside the task worktree"));
});

test("fix rounds: merges name the full branch ref", () => {
  for (const f of ["commands/lanes-run.md", "skills/lanes/SKILL.md"]) {
    assert.ok(read(f).includes("refs/heads/lanes/<task-id>"), `${f} should merge the full ref`);
  }
  assert.ok(read("commands/lanes-highway.md").includes("refs/heads/highway/<id>"));
});

test("fix rounds: docs say config changes stop in-flight tasks", () => {
  for (const f of ["commands/lanes-config.md", "docs/USER-GUIDE.md"]) assert.match(read(f), /in-flight\s+tasks/);
});
```

- [ ] **Step 2: Run and confirm all four fail**

Run: `node --test --test-name-pattern="^fix rounds" tests/conformance.test.mjs`

- [ ] **Step 3: Edit the commands and skill**

- `lanes-run.md` FIX step: write the reviewer's delta verbatim to `<worktree>/<tasks_dir>/<task-id>.fix-<n>.md`, with no copy in main. Dispatch the implementer with it and the same worktree, then the reviewer with the original, the delta and the report. Never commit between rounds. A gate refusal of `head_moved`, `config_changed` or `spec_changed` parks the task with the reason.
- `lanes-run.md` APPROVE step: the commit includes the delta files.
- Don't run `attention` on a delta: its Touch is a subset already checked, and `attention` refuses an empty Touch. Say so in the FIX step.
- Every documented merge of a task or stream branch, in `lanes-run.md`, `lanes-highway.md` and `SKILL.md`, uses the full ref: `git merge refs/heads/lanes/<task-id>`, `git merge refs/heads/highway/<id>`. Say why once: a same-named tag would win over the short name. Leave the human's final `git merge highway/integration` line as it is; a conformance test pins it.
- `lanes-run.md` failover: re-dispatch the current spec (original or delta). Partial work stays in place; the gate reports it as `carried`. Run the audit "from inside the task worktree".
- `lanes-highway.md`: point its failover text at the same rules, and say deltas go in the task worktree.
- `SKILL.md`: add FIX to item 3 with the same steps, and "FIX rounds need a worktree" with the two choices from §8. Item 6 refers back to it.
- `lanes-config.md`: changing any setting stops in-flight tasks until it is restored or the task is restarted.

- [ ] **Step 4: Edit `docs/USER-GUIDE.md`**

- Step 5 of the manual flow: where the delta goes.
- "When something refuses": add `head_moved`, `config_changed`, `fix_round` and the older-record refusal, each with its one action.
- Upgrade note: finish in-flight tasks before updating the plugin.
- In the "not clean" entry, say that a task's own worktree may carry work between rounds.

- [ ] **Step 5: Run the full check**

Expected: `rc=0`, `todo 0`.

- [ ] **Step 6: Commit**

```bash
git add commands/lanes-run.md commands/lanes-highway.md commands/lanes-config.md skills/lanes/SKILL.md docs/USER-GUIDE.md tests/conformance.test.mjs
git commit -m "docs: FIX rounds, failover and config changes under one baseline"
```

## Not covered by these tests

No test runs a live Codex or Lanes agent. After Task 7, one real FIX round in a scratch project is the check that the agents follow the new prose.
