// Structural conformance suite for the Lanes plugin sources.
// Never imports bin/lanes-validate.mjs (it executes its CLI at module
// bottom) — source-level invariants are asserted textually via read().
// One test() per spec item (docs/superpowers/specs/
// 2026-07-25-conformance-suite-design.md §5); test names cite the item.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { read, repoRoot } from "./helpers.mjs";

function listMdFiles(dir) {
  return fs
    .readdirSync(path.join(repoRoot, dir))
    .filter((f) => f.endsWith(".md"))
    .map((f) => `${dir}/${f}`)
    .sort();
}

// Recursively lists every file under `relDir`, as repo-relative,
// forward-slash paths.
function walkFiles(relDir) {
  const out = [];
  (function rec(dirAbs, prefix) {
    for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
      const childAbs = path.join(dirAbs, entry.name);
      const childRel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) rec(childAbs, childRel);
      else out.push(`${relDir}/${childRel}`);
    }
  })(path.join(repoRoot, relDir), "");
  return out;
}

// ------------------------------------------------------------- §5.1

test("§5.1 plugin manifest", () => {
  const manifest = JSON.parse(read(".claude-plugin/plugin.json"));
  assert.equal(manifest.name, "lanes");
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(
    typeof manifest.description === "string" && manifest.description.trim().length > 0,
    "manifest description should be non-empty"
  );
  const marketplace = JSON.parse(read(".claude-plugin/marketplace.json"));
  assert.equal(marketplace.plugins[0].version, manifest.version,
    "marketplace.json and plugin.json must carry the same version — bump both (docs/RELEASING.md)");
});

// ------------------------------------------------------------- §5.2

test("§5.2 hooks lockstep", () => {
  const hooks = JSON.parse(read("hooks/hooks.json"));
  const config = JSON.parse(read("templates/config.example.json"));
  // Exactly one dispatch gate, bound to the example config's dispatch
  // tool; the Bash read-only allow hook sits beside it and must never
  // displace it.
  const gates = hooks.hooks.PreToolUse.filter((h) => h.matcher === config.backend.dispatch_tool);
  assert.equal(gates.length, 1, "exactly one PreToolUse entry should match the dispatch tool");
  const command = gates[0].hooks[0].command;
  assert.ok(command.includes("hooks/lanes-dispatch-gate.mjs"), "hook command should reference the dispatch gate script");
  assert.ok(fs.existsSync(path.join(repoRoot, "hooks/lanes-dispatch-gate.mjs")), "hooks/lanes-dispatch-gate.mjs should exist");

  const allows = hooks.hooks.PreToolUse.filter((h) => h.matcher === "Bash");
  assert.equal(allows.length, 1, "exactly one PreToolUse entry should match Bash (the read-only allow hook)");
  assert.ok(allows[0].hooks[0].command.includes("hooks/lanes-readonly-allow.mjs"),
    "the Bash hook command should reference the read-only allow script");
  assert.ok(fs.existsSync(path.join(repoRoot, "hooks/lanes-readonly-allow.mjs")), "hooks/lanes-readonly-allow.mjs should exist");
  assert.equal(hooks.hooks.PreToolUse.length, 2, "PreToolUse carries the dispatch gate and the read-only allow hook, nothing else");
});

// ------------------------------------------------------------- §5.3

test("§5.3 frontmatter", () => {
  const agentFiles = listMdFiles("agents");
  const commandFiles = listMdFiles("commands");
  const skillFile = "skills/lanes/SKILL.md";
  const nameRequired = new Set([...agentFiles, skillFile]);

  for (const f of [...agentFiles, ...commandFiles, skillFile]) {
    const content = read(f);
    assert.ok(content.startsWith("---\n"), `${f} should start with a --- frontmatter fence`);
    const closeIdx = content.indexOf("\n---", 4);
    assert.ok(closeIdx !== -1, `${f} frontmatter should be closed with a second ---`);
    const front = content.slice(0, closeIdx);
    const descMatch = front.match(/^description:\s*(.*)$/m);
    assert.ok(descMatch, `${f} frontmatter should contain description:`);
    const descValue = descMatch[1].trim();
    if (descValue === "" || descValue === ">") {
      const after = front.slice(front.indexOf(descMatch[0]) + descMatch[0].length);
      const nextLine = after.split("\n")[1] ?? "";
      assert.ok(
        nextLine.trim().length > 0,
        `${f} frontmatter description: should have non-empty content on the following line`
      );
    } else {
      assert.ok(descValue.length > 0, `${f} frontmatter description: should be non-empty`);
    }
    if (nameRequired.has(f)) {
      assert.ok(front.includes("name:"), `${f} frontmatter should contain name:`);
    }
  }
});

// ------------------------------------------------------------- §5.4

test("§5.4 cross-references resolve", () => {
  const files = [...listMdFiles("agents"), ...listMdFiles("commands"), "skills/lanes/SKILL.md", ...listMdFiles("templates")];
  const re = /\$\{CLAUDE_PLUGIN_ROOT\}\/([A-Za-z0-9_\-./]+)/g;
  let checked = 0;
  for (const f of files) {
    const content = read(f);
    for (const m of content.matchAll(re)) {
      checked++;
      let captured = m[1];
      captured = captured.replace(/\.$/, "");
      assert.ok(
        fs.existsSync(path.join(repoRoot, captured)),
        `${f}: \${CLAUDE_PLUGIN_ROOT}/${captured} should resolve to an existing file`
      );
    }
  }
  assert.ok(checked > 0, "expected at least one ${CLAUDE_PLUGIN_ROOT}/... cross-reference to check");
});

// ------------------------------------------------------------- §5.5

test("§5.5 config vocabulary sync", () => {
  const VOCAB = {
    project: ["app_subdir", "command_prefix"],
    commands: ["test", "lint", "typecheck", "acceptance_runner"],
    backend: ["name", "dispatch_tool", "reply_tool", "approval_mode", "tiers", "ratelimit_signal", "failover_tiers"],
    routing: ["security_routed", "do_not_touch", "attention"],
    review_suite: ["suite_command", "id_pattern", "id_index", "route_map"],
    pipeline: ["plans_dir", "tasks_dir", "ledger"],
    automation: ["level", "max_fix_rounds"],
  };

  // (a) templates/config.example.json key paths equal VOCAB exactly.
  const config = JSON.parse(read("templates/config.example.json"));
  const expectedTop = ["schema_version", ...Object.keys(VOCAB)].sort();
  assert.deepEqual(Object.keys(config).sort(), expectedTop, "config.example.json top-level keys should match VOCAB exactly");
  for (const [block, fields] of Object.entries(VOCAB)) {
    assert.deepEqual(
      Object.keys(config[block]).sort(),
      [...fields].sort(),
      `config.example.json block '${block}' keys should match VOCAB exactly`
    );
  }

  // (b) validator's SCHEMA_V1 declares the same block/field names.
  const src = read("bin/lanes-validate.mjs");
  const schemaMatch = src.match(/const SCHEMA_V1 = \{([\s\S]*?)\n\};/);
  assert.ok(schemaMatch, "expected to find a SCHEMA_V1 = { ... }; block in the validator source");
  const schemaText = schemaMatch[1];
  for (const block of Object.keys(VOCAB)) {
    assert.ok(schemaText.includes(block), `SCHEMA_V1 should contain block name '${block}'`);
  }
  for (const fields of Object.values(VOCAB)) {
    for (const field of fields) {
      assert.ok(schemaText.includes(field), `SCHEMA_V1 should contain field name '${field}'`);
    }
  }
  const blockNames = new Set(Object.keys(VOCAB));
  const allFields = new Set(Object.values(VOCAB).flat());
  const candidates = [...schemaText.matchAll(/^\s{2,}([a-z_]+):/gm)].map((m) => m[1]);
  assert.ok(candidates.length > 0, "expected to extract at least one candidate key from SCHEMA_V1");
  for (const c of candidates) {
    assert.ok(
      blockNames.has(c) || allFields.has(c),
      `SCHEMA_V1 candidate key '${c}' is not a known VOCAB block or field name`
    );
  }

  // (c) templates/config.example.md has a heading for every block plus schema_version.
  const configMd = read("templates/config.example.md");
  assert.ok(configMd.includes("## `schema_version`"), "config.example.md should have a '## `schema_version`' heading");
  for (const block of Object.keys(VOCAB)) {
    assert.ok(configMd.includes(`## \`${block}\``), `config.example.md should have a '## \`${block}\`' heading`);
  }

  // (d) commands/lanes-doctor.md's migration maps every legacy field name.
  const doctorMd = read("commands/lanes-doctor.md");
  const legacyFields = [
    "app_subdir",
    "command_prefix",
    "test",
    "lint",
    "typecheck",
    "acceptance_runner",
    "dispatch_tool",
    "reply_tool",
    "approval_mode",
    "tiers",
    "ratelimit_signal",
    "security_routed",
    "do_not_touch",
    "review_suite",
    "plans_dir",
    "tasks_dir",
    "ledger",
  ];
  for (const field of legacyFields) {
    assert.ok(doctorMd.includes(field), `lanes-doctor.md should mention legacy field '${field}'`);
  }
  assert.ok(doctorMd.includes("schema_version: 1"), "lanes-doctor.md should mention 'schema_version: 1'");

  // (e) commands/lanes-init.md names every required block.
  const initMd = read("commands/lanes-init.md");
  for (const block of ["project", "commands", "backend", "routing", "pipeline", "review_suite"]) {
    assert.ok(initMd.includes(`\`${block}\``), `lanes-init.md should mention '\`${block}\`'`);
  }
  assert.ok(initMd.includes("schema_version: 1"), "lanes-init.md should mention 'schema_version: 1'");
});

// ------------------------------------------------------------- §5.6

test("§5.6 status taxonomy lockstep", () => {
  const ENUM = "IMPLEMENTED | IMPLEMENTED_WITH_DEVIATIONS | BLOCKED | BACKEND_FAILURE | RATE_LIMITED";
  const count = (text, needle) => text.split(needle).length - 1;

  assert.equal(count(read("agents/lanes-implementer.md"), ENUM), 1, "implementer should enumerate the taxonomy exactly once");
  assert.equal(count(read("templates/TEMPLATE.md"), ENUM), 1, "TEMPLATE.md should enumerate the taxonomy exactly once");
  assert.equal(count(read("agents/lanes-reviewer.md"), ENUM), 0, "reviewer should never enumerate the taxonomy");

  // Standalone-DONE check.
  const files = [
    ...walkFiles("agents"),
    ...walkFiles("commands"),
    ...walkFiles("skills"),
    ...walkFiles("templates"),
    "README.md",
  ];
  for (const f of files) {
    const content = read(f);
    assert.ok(!/\bDONE\b/.test(content), `${f} should not contain a standalone DONE token`);
  }

  // Pairing rule presence.
  const implementer = read("agents/lanes-implementer.md");
  assert.ok(implementer.includes('DEVIATIONS is "none"'), 'implementer should contain DEVIATIONS is "none"');
  assert.ok(implementer.includes("DEVIATIONS must be non-empty"), "implementer should contain DEVIATIONS must be non-empty");

  const reviewer = read("agents/lanes-reviewer.md");
  assert.ok(
    reviewer.includes('IMPLEMENTED requires DEVIATIONS "none"'),
    'reviewer should contain IMPLEMENTED requires DEVIATIONS "none"'
  );
  assert.ok(
    reviewer.includes("requires a non-empty DEVIATIONS list"),
    "reviewer should contain requires a non-empty DEVIATIONS list"
  );
});

// ------------------------------------------------------------- §5.7

test("§5.7 config-path sweep", () => {
  const allowed = new Set(["commands/lanes-doctor.md", "bin/lanes-validate.mjs", "templates/config.example.md"]);
  const files = [
    ...walkFiles("agents"),
    ...walkFiles("commands"),
    ...walkFiles("skills"),
    ...walkFiles("templates"),
    ...walkFiles("bin"),
    ...walkFiles("hooks"),
    "README.md",
    "docs/PATH-MATCHING.md",
  ];
  let sawAllowed = 0;
  for (const f of files) {
    const content = read(f);
    if (content.includes(".lanes/config.md")) {
      assert.ok(allowed.has(f), `${f} should not mention .lanes/config.md — only the sanctioned migration/hint surfaces may`);
      sawAllowed++;
    }
  }
  assert.equal(sawAllowed, allowed.size, "expected exactly the sanctioned files to mention .lanes/config.md");
});

// ------------------------------------------------------------- §5.8

test("§5.8 template shape", () => {
  const template = read("templates/TEMPLATE.md");
  const fenceMatch = template.match(/````markdown\n([\s\S]*?)\n````/);
  assert.ok(fenceMatch, "expected to find the ````markdown ... ```` fenced template block");
  const section = fenceMatch[1];
  const headings = [
    "## Meta",
    "## Objective",
    "## Context",
    "## Files",
    "### Touch",
    "### Do NOT touch",
    "## Interfaces",
    "## Constraints",
    "## Acceptance",
    "## Out of Scope",
    "## Report Format",
  ];
  for (const heading of headings) {
    const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const matches = section.match(new RegExp("^" + escaped + "$", "gm")) || [];
    assert.equal(matches.length, 1, `expected exactly one '${heading}' heading in the fenced template, found ${matches.length}`);
  }
});

// ------------------------------------------------------------- §5.9

test("§5.9 MATCH_VECTORS ↔ PATH-MATCHING.md", () => {
  function sourceVectors() {
    const src = read("bin/lanes-validate.mjs");
    const block = src.match(/const MATCH_VECTORS = \[([\s\S]*?)\n\];/)[1];
    const rows = block
      .split("\n")
      .map((l) => l.replace(/\/\/.*$/, "").trim())
      .filter((l) => l.startsWith("["))
      .map((l) => l.replace(/,\s*$/, ""));
    return rows.map((r) => JSON.parse(r));
  }

  function docVectors() {
    const md = read("docs/PATH-MATCHING.md");
    const section = md.split(/^## Examples.*$/m)[1];
    const out = [];
    for (const m of section.matchAll(/^\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*(yes|no)\s*\|/gm)) {
      out.push([m[1], m[2], m[3] === "yes"]);
    }
    return out;
  }

  const src = sourceVectors();
  const doc = docVectors();
  assert.ok(src.length > 0, "expected MATCH_VECTORS to be non-empty");
  assert.ok(doc.length > 0, "expected PATH-MATCHING.md examples to be non-empty");
  assert.equal(src.length, doc.length, "MATCH_VECTORS and PATH-MATCHING.md examples should have the same length");

  const srcSet = src.map((r) => JSON.stringify(r)).sort();
  const docSet = doc.map((r) => JSON.stringify(r)).sort();
  assert.deepEqual(srcSet, docSet, "MATCH_VECTORS and PATH-MATCHING.md examples should be set-equal");
});

// ------------------------------------------------------------ §5.10

test("§5.10 routing representation", () => {
  const routing = read("templates/ROUTING.md");
  assert.ok(routing.includes("**(a)"), "ROUTING.md should contain hard rule (a)");
  assert.ok(routing.includes("**(b)"), "ROUTING.md should contain hard rule (b)");
  assert.ok(routing.includes("**(c)"), "ROUTING.md should contain hard rule (c)");

  const reviewer = read("agents/lanes-reviewer.md");
  assert.ok(reviewer.includes("automatic REJECT"), "reviewer should contain the automatic REJECT language");
  assert.ok(reviewer.includes("security_routed"), "reviewer should reference security_routed");

  const template = read("templates/TEMPLATE.md");
  assert.ok(template.includes("Model hint: keep"), "TEMPLATE.md should contain 'Model hint: keep'");
  assert.ok(template.includes("security_routed"), "TEMPLATE.md Emission Rule 7 should reference security_routed");

  const emit = read("commands/lanes-emit.md");
  assert.ok(emit.includes("ROUTING.md"), "lanes-emit.md should name ROUTING.md");
  assert.ok(emit.includes("routing authority"), "lanes-emit.md should call ROUTING.md the routing authority");
});

// ------------------------------------------------------------ §5.11

test("§5.11 fixture leakage", () => {
  const files = [
    ...walkFiles("agents"),
    ...walkFiles("commands"),
    ...walkFiles("skills"),
    "templates/TEMPLATE.md",
    "templates/ROUTING.md",
    "README.md",
  ];
  for (const f of files) {
    const content = read(f);
    assert.ok(!/wisconsin-ice-exchange/i.test(content), `${f} should not mention wisconsin-ice-exchange`);
    assert.ok(!/\bWIX\b/.test(content), `${f} should not mention the WIX token`);
  }
});

// ------------------------------------------------------------ §5.12

test("§5.12 amendments discipline", () => {
  // Reviewer file: includes `## Amendments` and `Original sha256` and
  // does NOT include the retired `old text, new text` edit format
  const reviewer = read("agents/lanes-reviewer.md");
  assert.ok(reviewer.includes("`## Amendments`"), "reviewer should reference `## Amendments`");
  assert.ok(reviewer.includes("Original sha256"), "reviewer should reference 'Original sha256'");
  assert.ok(!reviewer.includes("old text,"), "reviewer should not include the retired edit-format phrase 'old text,'");

  // TEMPLATE.md: includes ## Amendments (created at first use and
  // Reviewer Checklist item 4 includes 'immutable'
  const template = read("templates/TEMPLATE.md");
  assert.ok(
    template.includes("## Amendments (created at first use"),
    "TEMPLATE.md should include the '## Amendments (created at first use' section"
  );
  assert.ok(
    template.includes("immutable after dispatch"),
    "Reviewer Checklist item 4 should include 'immutable after dispatch'"
  );
});

// ------------------------------------------------- Roundabout (2026-07-25)

test("roundabout: /lanes-run command structure", () => {
  const cmd = read("commands/lanes-run.md");
  assert.ok(cmd.startsWith("---\n"), "lanes-run.md should start with a frontmatter fence");
  for (const term of [
    "roundabout", "max_fix_rounds", "REJECT", "BLOCKED", "BACKEND_FAILURE",
    "RATE_LIMITED", "security-routed", "park", "worktree create", "Task/Lane Map",
  ]) {
    assert.ok(cmd.includes(term), `lanes-run.md should mention ${JSON.stringify(term)}`);
  }
  assert.ok(!cmd.includes("git push"), "the roundabout walk must never push to a remote");
});

test("roundabout: SKILL.md references the automation ladder", () => {
  const skill = read("skills/lanes/SKILL.md");
  assert.ok(skill.includes("/lanes-run"), "SKILL.md should reference /lanes-run");
  assert.ok(skill.includes("automation.level"), "SKILL.md should reference automation.level");
});

test("roundabout: config examples document automation", () => {
  const json = JSON.parse(read("templates/config.example.json"));
  assert.equal(json.automation.level, "manual",
    "the example must not model turning automation on by default");
  assert.equal(json.automation.max_fix_rounds, 2);
  const md = read("templates/config.example.md");
  assert.ok(md.includes("## `automation`"), "config.example.md should have an automation section");
  for (const term of ["manual", "verdicts", "roundabout", "max_fix_rounds"]) {
    assert.ok(md.includes(term), `config.example.md should document ${JSON.stringify(term)}`);
  }
});

test("rename: no live surface still says 'conveyor'", () => {
  // Historical records (docs/superpowers/**, whiteboard.md, RELEASING.md)
  // and this test file keep their mentions; every operative surface must not —
  // except bin/lanes-validate.mjs, which intentionally still names "conveyor"
  // as the detection string for its legacy-value migration hint.
  const offenders = [];
  const scan = (rel) => {
    for (const entry of fs.readdirSync(path.join(repoRoot, rel), { withFileTypes: true })) {
      const relPath = `${rel}/${entry.name}`;
      if (entry.isDirectory()) scan(relPath);
      else if (relPath === "bin/lanes-validate.mjs") continue;
      else if (/conveyor/i.test(fs.readFileSync(path.join(repoRoot, relPath), "utf8"))) {
        offenders.push(relPath);
      }
    }
  };
  for (const dir of ["bin", "commands", "agents", "skills", "templates", "hooks"]) scan(dir);
  for (const file of ["README.md", "docs/USER-GUIDE.md"]) {
    if (/conveyor/i.test(read(file))) offenders.push(file);
  }
  assert.deepEqual(offenders, [], `live surfaces still mention 'conveyor': ${offenders.join(", ")}`);
});

// -------------------------------------------------- Highways (2026-07-25)

test("highways: /lanes-highway command structure", () => {
  const cmd = read("commands/lanes-highway.md");
  assert.ok(cmd.startsWith("---\n"), "lanes-highway.md should start with a frontmatter fence");
  for (const term of [
    "highways", "stream map", "territory", "depends-on", "lanes-stream-planner",
    "attention", "highway/integration", "park", "Integration review", "Task/Lane Map",
    "worktree create --stream",
  ]) {
    assert.ok(cmd.includes(term), `lanes-highway.md should mention ${JSON.stringify(term)}`);
  }
  assert.ok(!cmd.includes("git push"), "a highway run must never push to a remote");
  assert.ok(cmd.includes("never committed to, merged into, or checked"),
    "lanes-highway.md should state the never-touch-working-branch rule");
  assert.ok(cmd.includes("A KEEP task whose Touch matches any `routing.attention` category"),
    "lanes-highway.md should park attention-matched KEEP tasks");
});

test("highways: stream planner agent plans only", () => {
  const agent = read("agents/lanes-stream-planner.md");
  assert.ok(agent.includes("name: lanes-stream-planner"), "agent frontmatter should carry its name");
  for (const term of ["territory", "Task/Lane Map", "(LANE: KEEP)", "interfaces"]) {
    assert.ok(agent.includes(term), `lanes-stream-planner.md should mention ${JSON.stringify(term)}`);
  }
  assert.ok(agent.includes("You never execute anything"),
    "the stream planner must declare itself planning-only");
});

test("highways: lanes-run accepts both levels and parks attention", () => {
  const cmd = read("commands/lanes-run.md");
  assert.ok(cmd.includes('"roundabout"') && cmd.includes('"highways"'),
    "lanes-run.md precondition should name both accepted levels");
  assert.ok(cmd.includes("attention --spec"), "lanes-run.md should call the attention subcommand");
  assert.ok(cmd.includes("Security-routed or attention-matched KEEP task"),
    "lanes-run.md should park attention-matched KEEP tasks");
});

test("highways: SKILL.md references /lanes-highway", () => {
  const skill = read("skills/lanes/SKILL.md");
  assert.ok(skill.includes("/lanes-highway"), "SKILL.md should reference /lanes-highway");
  assert.ok(skill.includes("routing.attention"), "SKILL.md should reference routing.attention");
});

test("highways: config templates document attention and the fourth rung", () => {
  const json = JSON.parse(read("templates/config.example.json"));
  assert.ok(json.routing.attention && typeof json.routing.attention === "object" && !Array.isArray(json.routing.attention),
    "config.example.json should carry a routing.attention object");
  assert.equal(json.automation.level, "manual",
    "the example must still not model turning automation on");
  const md = read("templates/config.example.md");
  assert.ok(md.includes("`attention`"), "config.example.md should document attention");
  assert.ok(md.includes('"highways"'), "config.example.md should document the highways rung");
});

// ------------------------------------------------ User guide (2026-07-25)

test("user guide: load-bearing facts stay true", () => {
  const guide = read("docs/USER-GUIDE.md");

  // The ladder, in order, and its declaration surface.
  assert.ok(guide.includes("`manual → verdicts → roundabout → highways`"),
    "the guide should state the four-rung ladder in order");
  for (const term of ["automation", "max_fix_rounds", ".lanes/config.json"]) {
    assert.ok(guide.includes(term), `the guide should mention ${JSON.stringify(term)}`);
  }

  // Every user-facing command and agent it teaches must still exist by name.
  for (const term of [
    "/lanes-init", "/lanes-doctor", "/lanes-emit", "/lanes-run <plan>",
    "/lanes-highway <feature>", "lanes-implementer", "lanes-reviewer",
  ]) {
    assert.ok(guide.includes(term), `the guide should mention ${JSON.stringify(term)}`);
  }

  // Park semantics and the safety floor.
  for (const term of [
    "park", "routing.attention", "security_routed", "REJECT", "APPROVE",
    "highway/integration", "git merge highway/integration",
  ]) {
    assert.ok(guide.includes(term), `the guide should mention ${JSON.stringify(term)}`);
  }
  assert.ok(!guide.includes("git push"), "the guide must not teach pushing as part of any run");

  // Its cross-links resolve, and the README actually points readers at it.
  for (const target of [
    "templates/config.example.md", "templates/ROUTING.md", "skills/lanes/SKILL.md",
    "commands/lanes-run.md", "commands/lanes-highway.md", "docs/PATH-MATCHING.md",
  ]) {
    assert.ok(fs.existsSync(path.join(repoRoot, target)),
      `guide link target should exist: ${target}`);
  }
  assert.ok(read("README.md").includes("docs/USER-GUIDE.md"),
    "README should link the user guide");
});

// ------------------------------------------------ Claude failover (2026-07-26)

test("failover agent: lanes-claude-implementer contract", () => {
  const agent = read("agents/lanes-claude-implementer.md");
  assert.ok(agent.includes("name: lanes-claude-implementer"),
    "agent frontmatter should carry its name");
  assert.ok(!agent.includes("mcp__"),
    "the failover agent must not name any MCP tool — it has no external backend");
  for (const term of [
    "gate --spec",
    "audit --task",
    "Never run any git command that writes",
    "the controller owns git state",
    "STATUS: IMPLEMENTED | IMPLEMENTED_WITH_DEVIATIONS | BLOCKED",
  ]) {
    assert.ok(agent.includes(term), `lanes-claude-implementer.md should mention ${JSON.stringify(term)}`);
  }
  assert.ok(!agent.includes("BLOCKED | BACKEND_FAILURE"),
    "the failover agent must not enumerate the five-status taxonomy — only three statuses are reachable");
});

// ------------------------------------------------ Controller failover (2026-07-26)

test("failover controller flow: commands, guide, templates agree", () => {
  const run = read("commands/lanes-run.md");
  const hwy = read("commands/lanes-highway.md");
  const guide = read("docs/USER-GUIDE.md");
  for (const [label, text] of [["lanes-run.md", run], ["lanes-highway.md", hwy], ["USER-GUIDE.md", guide]]) {
    assert.ok(text.includes("lanes-claude-implementer"), `${label} should name the failover agent`);
    assert.ok(text.includes("failover_tiers"), `${label} should name the config field`);
  }
  for (const term of [
    "audit --task",
    "implemented-by: claude/",
    "No third fallback",
    "No dry-state latch",
    "at the same model",
    "failover_tiers[min(i, failover_tiers.length - 1)]",
    "Failover never engages when `backend.failover_tiers` is absent",
  ]) {
    assert.ok(run.includes(term), `lanes-run.md should mention ${JSON.stringify(term)}`);
  }
  assert.ok(hwy.includes("implemented-by: claude/"),
    "lanes-highway.md review doc should carry the provenance marker");
  const exampleMd = read("templates/config.example.md");
  assert.ok(exampleMd.includes("lanes-claude-implementer"),
    "config.example.md should say who implements under failover");
});

// ------------------------------------------------ Rest stop (2026-07-26)

test("rest stop: seed pointer hook is wired", () => {
  const hooks = JSON.parse(read("hooks/hooks.json"));
  const pre = hooks.hooks.PreToolUse;
  assert.ok(Array.isArray(pre) && pre.some((h) => h.matcher === "mcp__codex__codex"),
    "the PreToolUse dispatch gate must survive the SessionStart addition");
  const session = hooks.hooks.SessionStart;
  assert.ok(Array.isArray(session) && session.length === 1,
    "hooks.json should carry exactly one SessionStart entry");
  const hookCmd = session[0].hooks[0].command;
  assert.ok(hookCmd.includes("lanes-validate.mjs") && hookCmd.includes("seed --check"),
    "the SessionStart hook should invoke the seed --check subcommand");
  const src = read("bin/lanes-validate.mjs");
  assert.ok(src.includes("seed --check"),
    "the validator usage string should document seed --check");
});

test("rest stop: lanes-rest-stop command contract", () => {
  const cmdMd = read("commands/lanes-rest-stop.md");
  for (const term of [
    "config-optional",
    "confirmed by the human before it is written",
    "Never push to a remote",
    "triplog.md",
    ".lanes/seed.md",
    "# Seed — YYYY-MM-DD",
    "HEAD at close",
    "First action on resume",
    ".lanes/worktrees/",
    "whiteboard.md",
  ]) {
    assert.ok(cmdMd.includes(term), `lanes-rest-stop.md should mention ${JSON.stringify(term)}`);
  }
});

test("rest stop: guide and README tell the same story", () => {
  const guide = read("docs/USER-GUIDE.md");
  for (const term of ["/lanes-rest-stop", "triplog.md", ".lanes/seed.md", "A rest-stop seed from"]) {
    assert.ok(guide.includes(term), `the guide should mention ${JSON.stringify(term)}`);
  }
  const readme = read("README.md");
  assert.ok(readme.includes("/lanes-rest-stop") && readme.includes("triplog.md"),
    "README should introduce the close-out ritual and the triplog");
});

// ------------------------------------------------ /lanes-config (2026-07-29)

test("config command: structure and hard rules", () => {
  const cmd = read("commands/lanes-config.md");
  assert.ok(cmd.startsWith("---\n"), "lanes-config.md should start with a frontmatter fence");
  for (const knob of ["trust", "fix-rounds", "approval", "tiers", "failover"]) {
    assert.ok(cmd.includes("`" + knob + "`"), `lanes-config.md should name the ${knob} knob`);
  }
  assert.ok(cmd.includes("config get") && cmd.includes("config set"),
    "lanes-config.md should call the config subcommand for both read and write");
  assert.ok(cmd.includes("ONLY write path"),
    "lanes-config.md should state the only-write-path rule");
  assert.ok(cmd.includes("never ask for confirmation"),
    "lanes-config.md should state immediate apply");
  assert.ok(cmd.includes("pre-authorization to"),
    "lanes-config.md should state the failover quota consequence");
});

test("config command: docs teach /lanes-config", () => {
  assert.ok(read("README.md").includes("/lanes-config"),
    "README should mention /lanes-config");
  assert.ok(read("docs/USER-GUIDE.md").includes("/lanes-config"),
    "the user guide should mention /lanes-config");
  assert.ok(read("templates/config.example.md").includes("/lanes-config"),
    "config.example.md should point at /lanes-config");
});

// ------------------------------------------------ Fix rounds (2026-12-21)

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

test("fix rounds: a moved HEAD is a REJECT, and parks a failover", () => {
  const rule = read("agents/lanes-reviewer.md").split("delegate commit is an automatic")[1]
    .split("**Every changed file must be")[0];
  assert.ok(rule.includes("`head_moved: true`"));
  const failover = read("commands/lanes-run.md").split("## Declared failover")[1];
  assert.match(failover, /`head_moved`[^→]*→\s+park/);
});

test("fix rounds: nothing is written over a planted delta path", () => {
  for (const f of ["commands/lanes-run.md", "skills/lanes/SKILL.md"]) {
    for (const term of ["ls -ld", "git cat-file -e <base_sha>:<tasks_dir>/<task-id>.fix-<n>.md"]) {
      assert.ok(read(f).includes(term), `${f} should check the delta path with ${JSON.stringify(term)}`);
    }
  }
  assert.match(read("agents/lanes-reviewer.md"), /`<task-id>\.fix-\*\.md` in\s+`out_of_scope`[^.]*REJECT/);
});

test("fix rounds: a finished delta, Revert included, is not a red-check blocker", () => {
  for (const f of ["agents/lanes-implementer.md", "agents/lanes-claude-implementer.md"]) {
    const redCheck = read(f).split("**Acceptance test command exists")[1].split("**Touch list is non-empty**")[0];
    for (const term of ["### Revert", "base_sha", "untracked"]) {
      assert.ok(redCheck.includes(term), `${f} red-check should mention ${JSON.stringify(term)}`);
    }
  }
});

test("fix rounds: the reviewer blames the operator only with a worktree", () => {
  const reviewer = read("agents/lanes-reviewer.md");
  const [config, spec] = reviewer.split("**`main_config_changed: true`**")[1]
    .split("**`spec_appendix_modified: true`**")[0].split("**`spec_modified: true`**");
  for (const item of [config, spec]) assert.match(item, /without\s+a\s+worktree/i);
});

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

// ':/<path>' reads a leading '_' or '@' as pathspec magic, so git exits
// 128 for root-level paths such as __tests__/ or @types/.
test("fix rounds: the restore check works for any root-level path", () => {
  for (const f of ["agents/lanes-implementer.md", "agents/lanes-claude-implementer.md", "agents/lanes-reviewer.md"]) {
    const text = read(f);
    assert.ok(text.includes('-- ":(top,literal)<path>"'), `${f} should use the literal pathspec`);
    assert.ok(!text.includes("-- :/<path>"), `${f} still uses ':/<path>'`);
  }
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
