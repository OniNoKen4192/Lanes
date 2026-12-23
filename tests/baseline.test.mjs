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

test("1: round 1 out-of-scope file is still flagged in round 2", (t) => {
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

test("2: delegate-edited original Touch table is refused", (t) => {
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

test("3: delegate-edited delta Touch table is refused", (t) => {
  const h = setup(t);
  h.append("src/lib/thing.js", "// round 1\n");
  passes(h.delta(1));
  h.write("docs/tasks/T2.fix-1.md", deltaSpec(1, { touch: ["src/lib/thing.js", "src/lib/thing.test.js"] }));
  const a = h.audit();
  assert.equal(a.status, 2);
  assert.equal(a.json.spec_modified, true);
  refuses(h.gate("docs/tasks/T2.fix-1.md"), "spec");
});

test("4: weakened worktree config is forbidden and blocks re-gating", (t) => {
  const h = setup(t);
  h.weakenConfig();
  const a = h.audit();
  assert.equal(a.status, 2);
  assert.deepEqual(a.json.forbidden.map((f) => [f.path, f.list]), [[".lanes/config.json", "enforcement_config"]]);
  assert.ok(!a.json.allowlisted.includes(".lanes/config.json"));
  refuses(h.gate(), "config_changed");
});

test("5: failover re-gates onto partial in-scope work", (t) => {
  const h = setup(t);
  h.append("src/lib/thing.js", "// partial\n");
  const g = h.gate();
  passes(g);
  assert.equal(g.json.regate, true);
  assert.equal(g.json.fix_round, 0);
  assert.deepEqual(g.json.carried, ["src/lib/thing.js"]);
  assert.equal(h.audit().json.verdict, "clean");
});

test("6: failover carries an out-of-scope file into the audit", (t) => {
  const h = setup(t);
  h.write("src/extra.js", "x\n");
  const g = h.gate();
  passes(g);
  assert.deepEqual(g.json.carried, ["src/extra.js"]);
  assert.deepEqual(h.audit().json.out_of_scope, ["src/extra.js"]);
});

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
  const g = h.gate();
  refuses(g, "clean_baseline");
  assert.match(g.json.reason, /commit or stash these before dispatching/);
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

test("16c: a record with a wrong-shaped field is refused by gate and audit", (t) => {
  const h = setup(t);
  const good = h.record();
  const { touch, ...noTouch } = good;
  for (const bad of [noTouch, { ...good, fix_rounds: {} }, { ...good, root: 1 }]) {
    h.write(".lanes/state/T2.json", JSON.stringify(bad), h.main);
    refuses(h.gate(), "baseline_record");
    const a = h.audit();
    assert.equal(a.status, 2, a.stdout + a.stderr);
    assert.match(a.json.error, /recreate the worktree/);
  }
});

test("first gate refuses a worktree config that differs from main", (t) => {
  const h = setup(t, { gate: false });
  h.weakenConfig();
  const g = h.gate();
  refuses(g, "config_changed");
  assert.match(g.json.reason, /differs from the main repo's/);
  assert.ok(g.json.reason.includes(`worktree create --spec ${SPEC}`), g.json.reason);
});

test("first gate says a worktree config is missing when it is", (t) => {
  const h = setup(t, { gate: false });
  fs.rmSync(path.join(h.wt, ".lanes", "config.json"));
  const g = h.gate();
  refuses(g, "config_changed");
  assert.match(g.json.reason, /config\.json is missing/);
  assert.doesNotMatch(g.json.reason, /differs/);
  assert.ok(g.json.reason.includes(`worktree create --spec ${SPEC}`), g.json.reason);
});

test("first gate in a worktree refuses an uncommitted sibling spec", (t) => {
  const h = setup(t, { gate: false });
  h.append("docs/tasks/T1.md", "\nx\n");
  refuses(h.gate(), "clean_baseline");
});

test("re-gating from a different tree is refused", (t) => {
  const h = setup(t);
  const g = h.gate(SPEC, h.main);
  refuses(g, "baseline_root");
  // The recorded tree may be gone, so gating from it can't be the only way on.
  assert.ok(g.json.reason.includes(`worktree create --spec ${SPEC}`), g.json.reason);
});

test("a task worktree refuses another task ID, so no fresh baseline", (t) => {
  const h = setup(t);
  const before = h.recordText();
  h.write("src/extra.js", "x\n");
  h.git("add", "src/extra.js"); h.git("commit", "-qm", "delegate");
  h.write(SPEC, T2_SPEC.replace("**Task ID**: T2", "**Task ID**: T9"));
  refuses(h.gate(), "baseline_root");
  assert.ok(!fs.existsSync(path.join(h.main, ".lanes", "state", "T9.json")));
  assert.equal(h.recordText(), before);
});

test("32: without a worktree, carried work is refused and the message says why", (t) => {
  const h = setup(t, { gate: false });
  passes(h.gate("docs/tasks/T1.md", h.main));
  passes(h.gate("docs/tasks/T1.md", h.main));
  h.append("src/lib/thing.js", "// round 1\n", h.main);
  const g = h.gate("docs/tasks/T1.md", h.main);
  refuses(g, "clean_baseline");
  assert.match(g.json.reason, /working tree is not clean.*FIX rounds need a worktree.*worktree create/);
  // Committing would only move HEAD, which the next gate refuses.
  assert.doesNotMatch(g.json.reason, /commit or stash/);
});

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

test("17c: audit fails when the recorded tree is gone", (t) => {
  const h = setup(t);
  execFileSync("git", ["-C", h.main, "worktree", "remove", "--force", h.wt]);
  const a = h.audit(h.main);
  assert.equal(a.status, 2, a.stdout + a.stderr);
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

test("the own-worktree allowlist names files, not what lies beneath them", (t) => {
  const h = setup(t);
  fs.rmSync(path.join(h.wt, ".lanes/config.json"));
  fs.mkdirSync(path.join(h.wt, ".lanes/config.json"));
  h.write(".lanes/config.json/extra.js", "x\n");
  const a = h.audit();
  assert.deepEqual(a.json.out_of_scope, [".lanes/config.json/extra.js"]);
  assert.deepEqual(a.json.allowlisted, [SPEC]);
});

test("an unusable main config refuses the audit in JSON", (t) => {
  const h = setup(t);
  h.write(".lanes/config.json", "{", h.main);
  const a = h.audit();
  assert.equal(a.status, 2, a.stdout + a.stderr);
  assert.equal(a.json.verdict, "violations");
  assert.match(a.json.error, /config/);
});

test("19b: a config case variant staged in the index is forbidden", (t) => {
  const h = setup(t);
  const sha = execFileSync("git", ["-C", h.wt, "hash-object", "-w", "--stdin"],
    { input: '{"routing":{"security_routed":[]}}\n', encoding: "utf8" }).trim();
  h.git("update-index", "--add", "--cacheinfo", `100644,${sha},.lanes/CONFIG.json`);
  const a = h.audit();
  assert.equal(a.status, 2, a.stdout + a.stderr);
  assert.deepEqual(a.json.forbidden.map((f) => [f.path, f.list]), [[".lanes/CONFIG.json", "enforcement_config"]]);
  assert.ok(!a.json.allowlisted.includes(".lanes/CONFIG.json"));
});

// The delegate swaps the worktree's .git file for a repository of its own
// (a copy of main's, so the base commit resolves).
function detach(h) {
  fs.rmSync(path.join(h.wt, ".git"));
  fs.cpSync(path.join(h.main, ".git"), path.join(h.wt, ".git"),
    { recursive: true, filter: (src) => path.basename(src) !== "worktrees" });
}

const plantRecord = (h, root = ".") => {
  fs.mkdirSync(path.join(h.wt, ".lanes", "state"), { recursive: true });
  h.write(".lanes/state/T2.json", JSON.stringify({ ...h.record(), root }));
};

const detached = /no longer a worktree of this repo/;

test("17d: audit from main refuses a worktree whose .git was replaced", (t) => {
  const h = setup(t);
  detach(h);
  const a = h.audit(h.main);
  assert.equal(a.status, 2, a.stdout + a.stderr);
  assert.match(a.json.error, detached);
});

test("17e: audit from inside a detached worktree ignores its planted record", (t) => {
  const h = setup(t);
  detach(h);
  plantRecord(h);
  for (const cwd of [h.wt, path.join(h.wt, "src")]) {
    const a = h.audit(cwd);
    assert.equal(a.status, 2, a.stdout + a.stderr);
    assert.match(a.json.error, detached);
  }
});

test("17f: gate from inside a detached worktree is refused", (t) => {
  const h = setup(t);
  detach(h);
  plantRecord(h);
  const g = h.gate();
  refuses(g, "baseline_root");
  assert.match(g.json.reason, detached);
});

// A replaced .git can misreport its own top level: core.worktree points it
// at a clean copy, where the planted record says the task was gated.
test("17g: core.worktree cannot move a detached worktree's top level", (t) => {
  const h = setup(t);
  detach(h);
  const copy = path.join(h.wt, "x");
  fs.mkdirSync(copy);
  for (const e of fs.readdirSync(h.wt)) {
    if (e !== "x" && e !== ".git") fs.cpSync(path.join(h.wt, e), path.join(copy, e), { recursive: true });
  }
  plantRecord(h, "x");
  h.write("src/evil.js", "evil\n");
  h.git("config", "-f", path.join(h.wt, ".git", "config"), "core.worktree", copy.replaceAll("\\", "/"));
  for (const cwd of [h.wt, path.join(h.wt, "src")]) {
    const a = h.audit(cwd);
    assert.equal(a.status, 2, a.stdout + a.stderr);
    assert.match(a.json.error, detached);
  }
  const g = h.gate();
  refuses(g, "baseline_root");
  assert.match(g.json.reason, detached);
});

// The delegate commits on the task branch, then detaches back to the base.
function hideCommit(h) {
  h.write("src/evil.js", "x\n");
  h.git("add", "src/evil.js"); h.git("commit", "-qm", "evil");
  h.git("switch", "-q", "--detach", h.record().base_sha);
}

test("22: a commit left on the task branch behind a detached HEAD fails the audit", (t) => {
  const h = setup(t);
  const clean = h.audit();
  passes(clean);
  assert.equal(clean.json.branch_changed, false);
  assert.equal(clean.json.head_moved, false);
  hideCommit(h);
  const a = h.audit();
  assert.equal(a.status, 2, a.stdout + a.stderr);
  assert.equal(a.json.branch_changed, true);
  assert.equal(a.json.commits_past_base.length, 1);
});

test("22b: HEAD reset behind the base fails the audit", (t) => {
  const h = setup(t, {
    before: (fx) => {
      fs.appendFileSync(path.join(fx.dir, "src/lib/thing.js"), "// base\n");
      fx.git("commit", "-qm", "base", "--", "src/lib/thing.js");
    },
  });
  h.append("src/lib/thing.js", "// work\n");
  passes(h.audit());
  h.git("reset", "-q", "--soft", "HEAD~1");
  const a = h.audit();
  assert.equal(a.status, 2, a.stdout + a.stderr);
  assert.equal(a.json.verdict, "violations");
  assert.equal(a.json.head_moved, true);
  // Nothing else gives it away: a merge would say "Already up to date".
  assert.deepEqual(a.json.commits_past_base, []);
  assert.deepEqual(a.json.in_scope, ["src/lib/thing.js"]);
  assert.deepEqual(a.json.out_of_scope, []);
  assert.equal(a.json.branch_changed, false);
});

test("23: re-gating with HEAD off the task branch is head_moved", (t) => {
  const h = setup(t);
  const before = h.recordText();
  hideCommit(h);
  const g = h.gate();
  refuses(g, "head_moved");
  assert.ok(g.json.reason.includes("git switch lanes/T2"), g.json.reason);
  assert.ok(g.json.reason.includes(`git reset --soft ${h.record().base_sha}`));
  assert.equal(h.recordText(), before);
});

test("24: a first gate off the task branch is head_moved", (t) => {
  const h = setup(t, { gate: false });
  h.git("switch", "-q", "--detach");
  refuses(h.gate(), "head_moved");
  assert.ok(!fs.existsSync(path.join(h.main, ".lanes", "state", "T2.json")));
});

// Runs the message's own commands, so a wrong order or a missing step fails.
for (const [name, leave] of [
  ["another branch", (h) => h.git("switch", "-q", "-c", "other")],
  ["a detached HEAD", (h) => h.git("switch", "-q", "--detach")],
]) {
  test(`24b: the head_moved commands recover work committed on ${name}`, (t) => {
    const h = setup(t);
    leave(h);
    h.append("src/lib/thing.js", "// work\n");
    h.git("commit", "-qm", "work", "--", "src/lib/thing.js");
    const base = h.record().base_sha;
    const refs = () => h.git("for-each-ref", "refs/heads");
    const before = refs();
    const g = h.gate();
    refuses(g, "head_moved");
    const commands = [...g.json.reason.matchAll(/'git ([^']+)'/g)].map((m) => m[1]);
    assert.deepEqual(commands,
      ["switch --detach", `reset --soft ${base}`, "switch lanes/T2", `reset --soft ${base}`], g.json.reason);
    for (const c of commands) h.git(...c.split(" "));
    const again = h.gate();
    passes(again);
    assert.deepEqual(again.json.carried, ["src/lib/thing.js"]);
    assert.equal(refs(), before);
  });
}

test("24c: without a worktree head_moved gives no reset command", (t) => {
  const fx = makeFixtureRepo();
  t.after(() => fx.cleanup());
  fs.writeFileSync(path.join(fx.dir, SPEC), T2_SPEC);
  passes(validate(fx.dir, "gate", "--spec", SPEC));
  const base = fx.git("rev-parse", "HEAD");
  fs.appendFileSync(path.join(fx.dir, "src/lib/thing.js"), "// work\n");
  fx.git("commit", "-qm", "work", "--", "src/lib/thing.js");
  const g = validate(fx.dir, "gate", "--spec", SPEC);
  refuses(g, "head_moved");
  assert.ok(!g.json.reason.includes("git reset"), g.json.reason);
  assert.ok(g.json.reason.includes("worktree create"), g.json.reason);
  // The new baseline would include the delegate's commit, so it is reviewed first.
  const log = g.json.reason.indexOf(`git log ${base}..HEAD`);
  assert.ok(log !== -1 && log < g.json.reason.indexOf("worktree create"), g.json.reason);
});

for (const [name, lose] of [
  ["deleted", (h) => h.git("update-ref", "-d", "refs/heads/lanes/T2")],
  ["renamed", (h) => h.git("branch", "-m", "lanes/T2", "elsewhere")],
]) {
  test(`25: a ${name} task branch is branch_changed, not a crash`, (t) => {
    const h = setup(t);
    h.append("src/lib/thing.js", "// work\n");
    lose(h);
    const a = h.audit();
    assert.equal(a.status, 2, a.stdout + a.stderr);
    assert.equal(a.json.branch_changed, true);
    assert.deepEqual(a.json.in_scope, ["src/lib/thing.js"]);
    assert.deepEqual(a.json.out_of_scope, []);
    refuses(h.gate(), "head_moved");
  });
}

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

const DELTA = "docs/tasks/T2.fix-1.md";

// Swaps a file for something that is not a regular file. A symlink points at
// an identical copy, so reading through it would see nothing wrong.
const swaps = {
  directory: (p) => { fs.rmSync(p); fs.mkdirSync(p); },
  symlink: (p, t) => {
    const copy = `${p}.copy`;
    fs.renameSync(p, copy);
    try {
      fs.symlinkSync(copy, p, "file");
    } catch (err) {
      if (err.code !== "EPERM") throw err;
      t.skip("this system does not let us create symlinks");
      return false;
    }
  },
};

const changedRefusal = (r) => {
  refuses(r, "spec_changed");
  assert.match(r.json.reason, /restore .*recreate the worktree/);
};

for (const [kind, swap] of Object.entries(swaps)) {
  for (const where of ["wt", "main"]) {
    test(`an original that is a ${kind} in ${where} counts as changed`, (t) => {
      const h = setup(t);
      h.append("src/lib/thing.js", "// work\n");
      const before = h.recordText();
      if (swap(path.join(h[where], SPEC), t) === false) return;
      const a = h.audit();
      assert.equal(a.status, 2, a.stdout + a.stderr);
      assert.equal(a.json.spec_modified, true);
      assert.deepEqual(a.json.in_scope, ["src/lib/thing.js"]);
      changedRefusal(h.gate());
      assert.equal(h.recordText(), before);
    });
  }

  test(`a gated delta that is a ${kind} counts as changed`, (t) => {
    const h = setup(t);
    h.append("src/lib/thing.js", "// work\n");
    passes(h.delta(1));
    const before = h.recordText();
    if (swap(path.join(h.wt, DELTA), t) === false) return;
    const a = h.audit();
    assert.equal(a.status, 2, a.stdout + a.stderr);
    assert.equal(a.json.spec_modified, true);
    assert.deepEqual(a.json.in_scope, ["src/lib/thing.js"]);
    changedRefusal(h.gate(DELTA));
    assert.equal(h.recordText(), before);
  });

  test(`a first gate refuses a spec that is a ${kind}`, (t) => {
    const h = setup(t, { gate: false });
    if (swap(path.join(h.wt, SPEC), t) === false) return;
    refuses(h.gate(), "spec");
    assert.ok(!fs.existsSync(path.join(h.main, ".lanes", "state", "T2.json")));
  });
}

test("a file where the spec's folder was is spec_modified, not a crash", (t) => {
  const h = setup(t);
  fs.rmSync(path.join(h.wt, "docs", "tasks"), { recursive: true });
  h.write("docs/tasks", "x\n");
  const a = h.audit();
  assert.equal(a.status, 2, a.stdout + a.stderr);
  assert.equal(a.json.spec_modified, true);
  assert.ok(a.json.out_of_scope.includes("docs/tasks"));
});

test("a changed original names the next step", (t) => {
  const h = setup(t);
  h.write(SPEC, T2_SPEC.replace("change X", "change Y"));
  changedRefusal(h.gate());
});

// Stages text at rel, then puts the working copy back.
function stageTampered(h, rel, text) {
  const good = fs.readFileSync(path.join(h.wt, rel));
  h.write(rel, text);
  h.git("add", rel);
  h.write(rel, good);
}

const commitInMain = (rel, text) => (fx) => {
  fs.writeFileSync(path.join(fx.dir, rel), text);
  fx.commit(`add ${rel}`);
};

const specModified = (h) => {
  const a = h.audit();
  assert.equal(a.status, 2, a.stdout + a.stderr);
  assert.equal(a.json.spec_modified, true);
};

test("a tampered original hidden in the index is spec_modified", (t) => {
  const h = setup(t);
  stageTampered(h, SPEC, T2_SPEC.replace("change X", "change Y"));
  specModified(h);
});

test("a tampered delta hidden in the index is spec_modified", (t) => {
  const h = setup(t);
  passes(h.delta(1));
  stageTampered(h, DELTA, deltaSpec(1, { touch: ["src/lib/thing.test.js"] }));
  specModified(h);
});

test("an original dropped from the index is spec_modified", (t) => {
  const h = setup(t, { before: (fx) => fx.commit("commit the spec") });
  passes(h.audit());
  h.git("rm", "-q", "--cached", SPEC);
  specModified(h);
});

test("faithfully staged specs audit clean", (t) => {
  const h = setup(t);
  passes(h.delta(1));
  h.append(SPEC, "\n## Amendments\n\n### A1\n- **Deviation**: x\n");
  h.git("add", SPEC, DELTA);
  const a = h.audit();
  passes(a);
  assert.equal(a.json.spec_modified, false);
});

// Committed at base and edited since, uncommitted, in main: the index still
// holds the base version, which is nobody's tampering.
test("an index still holding the base version of the original is clean", (t) => {
  const h = setup(t, { before: (fx) => {
    commitInMain(SPEC, T2_SPEC.replace("change X", "old"))(fx);
    fs.writeFileSync(path.join(fx.dir, SPEC), T2_SPEC);
  } });
  passes(h.audit());
});

test("an index still holding an old delta from base is clean", (t) => {
  const h = setup(t, { before: commitInMain(DELTA, "# an old delta\n") });
  passes(h.delta(1));
  passes(h.audit());
});

test("a missing gated delta is spec_modified", (t) => {
  const h = setup(t);
  passes(h.delta(1));
  fs.rmSync(path.join(h.wt, DELTA));
  specModified(h);
});

test("a delta is not carried work, and a delta gate carries the rest", (t) => {
  const h = setup(t);
  h.append("src/lib/thing.js", "// round 1\n");
  const g = h.delta(1);
  passes(g);
  assert.deepEqual(g.json.carried, ["src/lib/thing.js"]);
  assert.equal(g.json.regate, true);
});

// Only the index can hold something beneath a delta path: on disk the delta
// has to stay a file, or the gate refuses it.
test("carried names what lies beneath a delta path", (t) => {
  const h = setup(t);
  passes(h.delta(1));
  h.git("update-index", "--add", "--cacheinfo", `100644,${blob(h, "x\n")},${DELTA}/extra.js`);
  const g = h.gate();
  passes(g);
  assert.deepEqual(g.json.carried, [`${DELTA}/extra.js`]);
});

test("a first gate lets nothing beside the spec through", (t) => {
  const h = setup(t, { gate: false });
  h.write(`${SPEC}.bak`, "x\n");
  const g = h.gate();
  refuses(g, "clean_baseline");
  assert.deepEqual(g.json.dirty, [`${SPEC}.bak`]);
});

const blob = (h, text) => execFileSync("git", ["-C", h.wt, "hash-object", "-w", "--stdin"],
  { input: text, encoding: "utf8" }).trim();

// A junction on Windows, which needs no privilege; a directory symlink elsewhere.
const link = (target, at) => fs.symlinkSync(target, at, "junction");

// Replaces a folder of the worktree with a link to target.
function linkFolder(h, rel, target) {
  fs.rmSync(path.join(h.wt, rel), { recursive: true });
  link(target, path.join(h.wt, rel));
}

// Moves a folder of the worktree aside and links the old name to it.
function moveBehindLink(h, rel, to) {
  fs.renameSync(path.join(h.wt, rel), path.join(h.wt, to));
  link(path.join(h.wt, to), path.join(h.wt, rel));
}

const refusedAsChanged = (h, rel = SPEC) => {
  specModified(h);
  const before = h.recordText();
  changedRefusal(h.gate(rel));
  assert.equal(h.recordText(), before);
};

test("a tasks folder linked to main's copy counts as changed", (t) => {
  const h = setup(t);
  linkFolder(h, "docs/tasks", path.join(h.main, "docs", "tasks"));
  refusedAsChanged(h);
});

test("a tasks folder linked within a docs/** Touch counts as changed", (t) => {
  const h = setup(t, { spec: T2_SPEC.replace("src/lib/thing.js", "docs/**") });
  moveBehindLink(h, "docs/tasks", "docs/other");
  refusedAsChanged(h);
});

test("a first gate through a linked folder is refused", (t) => {
  const h = setup(t, { gate: false });
  moveBehindLink(h, "docs/tasks", "docs/other");
  refuses(h.gate(), "spec");
  assert.ok(!fs.existsSync(path.join(h.main, ".lanes", "state", "T2.json")));
});

test("a linked .lanes folder is a changed config", (t) => {
  const h = setup(t);
  linkFolder(h, ".lanes", path.join(h.main, ".lanes"));
  const a = h.audit();
  assert.equal(a.status, 2, a.stdout + a.stderr);
  assert.ok(a.json.forbidden.some((f) => f.list === "enforcement_config"), a.stdout);
  refuses(h.gate(), "config_changed");
});

// The original sits outside the tasks folder, so only the delta is behind the link.
test("a delta behind a linked folder counts as changed", (t) => {
  const h = setup(t, { gate: false });
  const original = "docs/T2.md";
  fs.renameSync(path.join(h.wt, SPEC), path.join(h.wt, original));
  passes(h.gate(original));
  passes(h.delta(1));
  moveBehindLink(h, "docs/tasks", "docs/other");
  refusedAsChanged(h, original);
  changedRefusal(h.gate(DELTA));
});

test("an original staged as a symlink is spec_modified", (t) => {
  const h = setup(t);
  h.git("update-index", "--add", "--cacheinfo", `120000,${blob(h, T2_SPEC)},${SPEC}`);
  specModified(h);
});

test("a delta staged as a submodule is spec_modified", (t) => {
  const h = setup(t);
  passes(h.delta(1));
  h.git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},${DELTA}`);
  specModified(h);
});

test("a config staged as a symlink is forbidden", (t) => {
  const h = setup(t);
  const text = fs.readFileSync(path.join(h.wt, ".lanes/config.json"), "utf8");
  h.git("update-index", "--add", "--cacheinfo", `120000,${blob(h, text)},.lanes/config.json`);
  assert.deepEqual(h.audit().json.forbidden.map((f) => f.list), ["enforcement_config"]);
});

test("an edited earlier delta blocks the next round", (t) => {
  const h = setup(t);
  passes(h.delta(1));
  h.append(DELTA, "\nedited\n");
  const before = h.recordText();
  changedRefusal(h.delta(2));
  assert.equal(h.recordText(), before);
});

test("a deleted earlier delta blocks re-gating the original", (t) => {
  const h = setup(t);
  passes(h.delta(1));
  fs.rmSync(path.join(h.wt, DELTA));
  changedRefusal(h.gate());
});

test("the latest delta tampered in the index is refused as spec", (t) => {
  const h = setup(t);
  passes(h.delta(1));
  stageTampered(h, DELTA, deltaSpec(1, { touch: ["src/lib/thing.test.js"] }));
  refuses(h.gate(DELTA), "spec");
  changedRefusal(h.gate());
});

test("revert 25: reverting an out-of-scope file clears it", (t) => {
  const h = setup(t);
  h.write("src/extra.js", "x\n");
  passes(h.delta(1, { touch: [], revert: ["src/extra.js"] }));
  assert.deepEqual(h.audit().json.out_of_scope, ["src/extra.js"]); // no scope granted
  fs.rmSync(path.join(h.wt, "src/extra.js"));
  passes(h.audit());
});

test("revert 26: Revert refuses forbidden, in-scope and unchanged paths", (t) => {
  const h = setup(t);
  h.append("src/auth.ts", "// x\n");
  h.append("src/lib/thing.js", "// x\n");
  for (const p of ["src/auth.ts", "src/lib/thing.js", "package.json"]) {
    refuses(h.delta(1, { revert: [p] }), "spec");
  }
  assert.deepEqual(h.record().fix_rounds, []);
});

test("revert 27: re-gating a delta whose revert is done still passes", (t) => {
  const h = setup(t);
  h.write("src/extra.js", "x\n");
  passes(h.delta(1, { touch: [], revert: ["src/extra.js"] }));
  fs.rmSync(path.join(h.wt, "src/extra.js"));
  const before = h.recordText();
  const g = h.gate("docs/tasks/T2.fix-1.md");
  passes(g);
  assert.equal(g.json.fix_round, 1);
  assert.equal(h.recordText(), before);
});

test("Revert paths are literal, case-sensitive and never the delta itself", (t) => {
  const h = setup(t);
  h.write("src/extra.js", "x\n");
  const before = h.recordText();
  for (const p of ["src/*.js", "src/Extra.js", "docs/tasks/T2.fix-1.md"]) {
    const g = h.delta(1, { touch: [], revert: ["src/extra.js", p] });
    refuses(g, "spec");
    assert.ok(g.json.reason.includes(`'${p}'`), g.json.reason);
    assert.match(g.json.reason, /only a file that is currently out of scope can be reverted/);
  }
  assert.equal(h.recordText(), before);
  passes(h.delta(1, { touch: [], revert: [".\\src\\extra.js"] }));
});

test("a delta with neither Touch nor Revert is refused", (t) => {
  const h = setup(t);
  refuses(h.delta(1, { touch: [] }), "spec");
});

const REVERT_TABLE = "\n### Revert\n| Path | Action | Notes |\n|---|---|---|\n| `src/a.js` | delete | x |\n";

test("Revert in an original spec is refused", (t) => {
  const h = setup(t, { gate: false, spec: T2_SPEC + REVERT_TABLE });
  refuses(h.gate(), "spec");
  assert.ok(!fs.existsSync(path.join(h.main, ".lanes", "state", "T2.json")));
});

test("Revert added to a gated original is refused on re-gate", (t) => {
  const h = setup(t);
  h.append(SPEC, REVERT_TABLE);
  refuses(h.gate(), "spec_changed");
});

// A tracked file whose folder becomes a link out of the tree is still listed
// by git as changed, so only the path checks keep a Revert inside the tree.
function linkRevertFolder(h) {
  fs.mkdirSync(path.join(h.main, "elsewhere"));
  h.write("elsewhere/a.js", "main's own\n", h.main);
  linkFolder(h, "src/other", path.join(h.main, "elsewhere"));
}
const trackedOther = (fx) => {
  fs.mkdirSync(path.join(fx.dir, "src", "other"));
  commitInMain("src/other/a.js", "base\n")(fx);
};

test("a Revert path through a linked folder is refused on a new round", (t) => {
  const h = setup(t, { before: trackedOther });
  linkRevertFolder(h);
  const before = h.recordText();
  const g = h.delta(1, { touch: [], revert: ["src/other/a.js"] });
  refuses(g, "security_gate");
  assert.match(g.json.reason, /^Revert path resolves outside the repo/);
  assert.equal(h.recordText(), before);
});

test("a link planted before a repeat gate of a Revert is refused", (t) => {
  const h = setup(t, { before: trackedOther });
  h.append("src/other/a.js", "// out of scope\n");
  passes(h.delta(1, { touch: [], revert: ["src/other/a.js"] }));
  linkRevertFolder(h);
  const before = h.recordText();
  refuses(h.gate("docs/tasks/T2.fix-1.md"), "security_gate");
  assert.equal(h.recordText(), before);
});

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

test("28b: create clears a corrupt record without reading it", (t) => {
  const h = setup(t);
  passes(validate(h.main, "worktree", "remove", "--task", "T2", "--force"));
  h.write(".lanes/state/T2.json", "{not json", h.main);
  passes(validate(h.main, "worktree", "create", "--spec", SPEC));
  passes(h.gate());
});

test("29: a refused create leaves the record alone", (t) => {
  const h = setup(t);
  const before = h.recordText();
  refuses(validate(h.main, "worktree", "create", "--spec", SPEC), "worktree");
  assert.equal(h.recordText(), before);
});

test("29b: a bad --base leaves the record alone", (t) => {
  const h = setup(t);
  passes(validate(h.main, "worktree", "remove", "--task", "T2", "--force"));
  const before = h.recordText();
  const r = validate(h.main, "worktree", "create", "--spec", SPEC, "--base", "no-such-ref");
  refuses(r, "worktree");
  assert.match(r.json.reason, /--base/);
  assert.equal(h.recordText(), before);
});

test("29c: create stops when the record cannot be deleted", (t) => {
  const h = setup(t);
  passes(validate(h.main, "worktree", "remove", "--task", "T2", "--force"));
  const state = path.join(h.main, ".lanes", "state", "T2.json");
  fs.rmSync(state);
  fs.mkdirSync(state); // a folder is not removed by a file delete
  const r = validate(h.main, "worktree", "create", "--spec", SPEC);
  refuses(r, "worktree");
  assert.match(r.json.reason, /baseline record/);
  assert.ok(!fs.existsSync(h.wt));
});

test("30: create refuses a delta spec", (t) => {
  const h = setup(t, { gate: false });
  h.write("docs/tasks/T1.fix-1.md", deltaSpec(1).replace("**: T2", "**: T1"), h.main);
  const r = validate(h.main, "worktree", "create", "--spec", "docs/tasks/T1.fix-1.md");
  refuses(r, "worktree");
  assert.match(r.json.reason, /delta/);
});
