#!/usr/bin/env node
// lanes-validate — deterministic scope gate for the Lanes pipeline.
// Subcommands: gate --spec <path> | audit --task <id> | selftest
// Behavior spec: docs/superpowers/specs/2026-07-24-scope-gate-design.md
// Config schema: docs/superpowers/specs/2026-07-24-config-schema-design.md §2.
// Matching semantics: docs/PATH-MATCHING.md (normative; keep in sync
// with MATCH_VECTORS below — the conformance suite will assert it).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

// ---------------------------------------------------------------- matching

function normalizePath(p) {
  let out = String(p).trim().replace(/\\/g, "/");
  if (out.startsWith("./")) out = out.slice(2);
  while (out.length > 1 && out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

function globToRegExp(pattern) {
  let rx = "";
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") { rx += "(?:[^/]+/)*"; i += 3; } // `**/` — zero or more whole segments
        else { rx += ".*"; i += 2; }                                 // trailing `**` — anything, crossing `/`
      } else { rx += "[^/]*"; i += 1; }                              // `*` — within one segment
    } else if (c === "?") { rx += "[^/]"; i += 1; }                  // `?` — one non-`/` char
    else { rx += c.replace(/[.+^${}()|[\]\\]/g, "\\$&"); i += 1; }
  }
  return new RegExp("^" + rx + "$", "i");
}

function matchesPattern(pattern, p) {
  const pat = normalizePath(pattern);
  const target = normalizePath(p);
  if (!/[*?]/.test(pat)) {
    // Literal pattern: matches the path itself and anything beneath it (§6.3).
    const esc = pat.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    return new RegExp("^" + esc + "(/|$)", "i").test(target);
  }
  return globToRegExp(pat).test(target);
}

function matchAny(patterns, p) {
  for (const pat of patterns) if (matchesPattern(pat, p)) return pat;
  return null;
}

// ---------------------------------------------------------------- config

// Strict, fail-closed validation of .lanes/config.json (schema v1).
// Behavior spec: docs/superpowers/specs/2026-07-24-config-schema-design.md §2.
// Unknown keys, wrong types, or a wrong schema_version are refusals —
// a misspelled security list must die loudly, never be silently ignored.

const SCHEMA_V1 = {
  project: { app_subdir: "string", command_prefix: "string" },
  commands: {
    test: "string",
    lint: "string",
    typecheck: "string",
    acceptance_runner: "string",
  },
  backend: {
    name: "string",
    dispatch_tool: "string",
    reply_tool: "string",
    approval_mode: "string",
    tiers: "string[]",
    ratelimit_signal: "string[]",
    failover_tiers: "string[]?",
  },
  routing: {
    security_routed: "string[]",
    do_not_touch: "string[]",
    attention: "topic_map?",
  },
  review_suite: {
    suite_command: "string",
    id_pattern: "string",
    id_index: "string",
    route_map: "route_map",
  },
  pipeline: { plans_dir: "string", tasks_dir: "string", ledger: "string" },
  automation: { level: "string", max_fix_rounds: "posint?" },
};
const OPTIONAL_BLOCKS = new Set(["review_suite", "automation"]);

function isStringArray(v) {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

function validateConfig(cfg) {
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) {
    return ["config root is not a JSON object"];
  }
  if (cfg.schema_version !== 1) {
    return [`schema_version must be the number 1, got ${JSON.stringify(cfg.schema_version)}`];
  }
  const errors = [];
  for (const key of Object.keys(cfg)) {
    if (key !== "schema_version" && !(key in SCHEMA_V1)) errors.push(`unknown key '${key}'`);
  }
  for (const [block, fields] of Object.entries(SCHEMA_V1)) {
    const val = cfg[block];
    if (val === undefined) {
      if (!OPTIONAL_BLOCKS.has(block)) errors.push(`required block '${block}' is missing`);
      continue;
    }
    if (typeof val !== "object" || val === null || Array.isArray(val)) {
      errors.push(`'${block}' must be a JSON object`);
      continue;
    }
    for (const key of Object.keys(val)) {
      if (!(key in fields)) errors.push(`unknown key '${block}.${key}'`);
    }
    for (const [key, type] of Object.entries(fields)) {
      const v = val[key];
      if (v === undefined) {
        if (!type.endsWith("?")) errors.push(`required field '${block}.${key}' is missing`);
      } else if (type === "posint?" && !(Number.isInteger(v) && v >= 1)) {
        errors.push(`'${block}.${key}' must be an integer >= 1`);
      } else if (type === "topic_map?"
          && (typeof v !== "object" || v === null || Array.isArray(v)
              || !Object.values(v).every(isStringArray))) {
        errors.push(`'${block}.${key}' must be an object mapping category names to arrays of glob strings`);
      } else if (type === "string" && typeof v !== "string") {
        errors.push(`'${block}.${key}' must be a string`);
      } else if (type === "string[]" && !isStringArray(v)) {
        errors.push(`'${block}.${key}' must be an array of strings`);
      } else if (type === "string[]?" && !isStringArray(v)) {
        errors.push(`'${block}.${key}' must be an array of strings`);
      } else if (type === "route_map"
          && (typeof v !== "object" || v === null || Array.isArray(v)
              || !Object.values(v).every(isStringArray))) {
        errors.push(`'${block}.${key}' must be an object mapping glob strings to arrays of ID strings`);
      }
    }
  }
  if (errors.length) return errors; // field rules below assume the structure above held
  if (cfg.backend.approval_mode !== "pilot" && cfg.backend.approval_mode !== "automated") {
    errors.push(`'backend.approval_mode' must be "pilot" or "automated", got ${JSON.stringify(cfg.backend.approval_mode)}`);
  }
  if (cfg.automation && !["manual", "verdicts", "roundabout", "highways"].includes(cfg.automation.level)) {
    errors.push(cfg.automation.level === "conveyor"
      ? `'automation.level' "conveyor" was renamed to "roundabout" — edit .lanes/config.json and set automation.level to "roundabout"`
      : `'automation.level' must be "manual", "verdicts", "roundabout", or "highways", got ${JSON.stringify(cfg.automation.level)}`);
  }
  if (cfg.backend.tiers.length === 0) errors.push("'backend.tiers' must be a non-empty array");
  for (const key of ["test", "acceptance_runner"]) {
    if (cfg.commands[key].trim() === "") {
      errors.push(`'commands.${key}' must be non-empty — "" is only allowed for lint and typecheck ("no such step")`);
    }
  }
  return errors;
}

function loadConfig(rootDir = ".") {
  const p = path.join(rootDir, ".lanes", "config.json");
  if (!fs.existsSync(p)) {
    throw new Error(fs.existsSync(path.join(rootDir, ".lanes", "config.md"))
      ? ".lanes/config.json not found, but a legacy .lanes/config.md exists — run /lanes-doctor to migrate it"
      : ".lanes/config.json not found — run /lanes-init first");
  }
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (err) {
    throw new Error(`.lanes/config.json is not valid JSON: ${String(err.message || err)}`);
  }
  const errors = validateConfig(cfg);
  if (errors.length) {
    throw new Error(`.lanes/config.json failed schema v1 validation: ${errors.join("; ")}`);
  }
  // Normalize (design specs 2026-07-25-roundabout-automation §2,
  // 2026-07-25-highways-streams §2.2, 2026-07-26-claude-failover §2):
  // downstream consumers never branch on absence — automation,
  // routing.attention, and backend.failover_tiers are always present.
  cfg.automation = {
    level: cfg.automation?.level ?? "manual",
    max_fix_rounds: cfg.automation?.max_fix_rounds ?? 2,
  };
  cfg.routing.attention = cfg.routing.attention ?? {};
  cfg.backend.failover_tiers = cfg.backend.failover_tiers ?? [];
  return cfg;
}

// ---------------------------------------------------------------- parsing

// Task and stream IDs become state filenames, branch names, and
// worktree paths VERBATIM. Sanitizing instead would collide distinct
// IDs (foo/bar and foo_bar both → foo_bar — one task's audit reading
// another task's baseline), so anything outside this charset is a
// refusal, never a conversion.
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function idError(id) {
  return `ID '${id}' is not a canonical Lanes ID — IDs name state files, branches, and worktrees verbatim and must match [A-Za-z0-9][A-Za-z0-9._-]* (e.g. <plan-slug>.03)`;
}

// The backticked first column of a `### <heading>` table.
function specTable(text, heading) {
  const section = (text.split(new RegExp(`^### ${heading}\\s*$`, "m"))[1] || "").split(/^### /m)[0];
  return [...section.matchAll(/^\|\s*`([^`]+)`\s*\|/gm)].map((m) => m[1]);
}

// Extracts what the gate/audit need from a TEMPLATE.md-conformant spec:
// Task ID, Model hint and Fix round from Meta, paths from the `### Touch`
// and `### Revert` tables.
function parseSpec(text) {
  const taskId = (text.match(/^\s*-\s+\*\*Task ID\*\*:\s*(\S+)/m) || [])[1];
  const modelHint = (text.match(/^\s*-\s+\*\*Model hint\*\*:\s*(\S+)/m) || [])[1];
  const fixRound = (text.match(/^\s*-\s+\*\*Fix round\*\*:[ \t]*(.*?)\s*$/m) || [])[1];
  return { taskId, modelHint, fixRound, touch: specTable(text, "Touch"), revert: specTable(text, "Revert") };
}

// A delta spec (fix-round design §5) carries the marker or the delta's
// name, so dropping one of the two never turns it into an original.
function isDeltaSpec(spec, specPath) {
  const name = path.posix.basename(normalizePath(specPath));
  const prefix = `${spec.taskId}.fix-`;
  return spec.fixRound !== undefined
    || (name.startsWith(prefix) && /^\d+\.md$/.test(name.slice(prefix.length)));
}

// The first delta Touch entry that is neither an original entry nor a
// literal path one of them matches (§5.1), or null.
function touchSubsetError(deltaTouch, originalTouch) {
  const original = originalTouch.map((t) => normalizePath(t).toLowerCase());
  return deltaTouch.find((entry) => {
    const p = normalizePath(entry);
    return !original.includes(p.toLowerCase()) && (/[*?]/.test(p) || !matchAny(originalTouch, p));
  }) ?? null;
}

// The immutable contract is everything ABOVE the "## Amendments" marker
// (design spec 2026-07-25-immutable-specs §2). Amendments are an
// append-only audit trail: hashing only the body lets the appendix grow
// without tripping spec_modified, while any edit to the original
// sections still trips it.
// The tail is trimmed so a natural blank separator before the marker
// (appending "\n## Amendments" to a newline-terminated file) is not a false tamper.
function specBody(text) {
  return text.split(/^## Amendments[ \t]*$/m)[0].replace(/\s+$/, "");
}

// The appendix (marker line down) is hashed separately: the audit
// reports spec_appendix_modified as an informational field the reviewer
// rules on — a legitimate controller-applied amendment between rounds
// changes it too, so it is never a violation by itself.
function specAppendix(text) {
  const m = text.match(/^## Amendments[ \t]*$/m);
  return m ? text.slice(m.index) : "";
}

// Mirrors the examples table in docs/PATH-MATCHING.md — keep in sync.
const MATCH_VECTORS = [
  // [pattern, path, expected]
  ["src/auth.ts", "src/auth.ts", true],
  ["src/auth.ts", "SRC/Auth.ts", true],                       // case-insensitive (§6.2)
  ["src/auth.ts", "src/auth.ts.bak", false],
  ["prisma/migrations", "prisma/migrations", true],           // bare dir = itself…
  ["prisma/migrations", "prisma/migrations/0001/m.sql", true],// …plus everything beneath (§6.3)
  ["prisma/migrations", "prisma/migrations2/x.sql", false],
  ["prisma/migrations/**", "prisma/migrations/0001/m.sql", true],
  ["prisma/migrations/**", "prisma/migrations", false],       // `/**` is strictly beneath
  ["src/components/ui/**", "src\\components\\ui\\button.tsx", true], // `\` normalization (§6.1)
  ["*.md", "README.md", true],
  ["*.md", "docs/README.md", false],                          // `*` never crosses `/`
  ["**/*.test.ts", "src/lib/x.test.ts", true],
  ["**/*.test.ts", "x.test.ts", true],                        // leading `**/` matches zero segments
  ["src/?pi.ts", "src/api.ts", true],
  ["src/?pi.ts", "src/a/pi.ts", false],                       // `?` is one non-`/` char
  [".env", ".env", true],
  [".env", ".env.example", false],                            // bare file ≠ prefix match
];

// ---------------------------------------------------------------- parse checks

// A schema-v1 config that must validate clean. SCHEMA_VECTORS mutate
// clones of it to probe each validation rule (spec §2).
const VALID_CONFIG = {
  schema_version: 1,
  project: { app_subdir: "myapp", command_prefix: "cd myapp &&" },
  commands: {
    test: "pnpm vitest run",
    lint: "pnpm eslint",
    typecheck: "pnpm tsc --noEmit",
    acceptance_runner: "pnpm vitest run",
  },
  backend: {
    name: "codex-mcp",
    dispatch_tool: "mcp__codex__codex",
    reply_tool: "mcp__codex__codex-reply",
    approval_mode: "pilot",
    tiers: ["sol", "terra", "luna"],
    ratelimit_signal: ["usage-cap", "429", "rate limit"],
  },
  routing: {
    security_routed: ["src/auth.ts", "prisma/migrations/**"],
    do_not_touch: ["pnpm-lock.yaml", ".env"],
  },
  pipeline: {
    plans_dir: "docs/superpowers/plans",
    tasks_dir: "docs/superpowers/tasks",
    ledger: ".superpowers/sdd/progress.md",
  },
};

// [label, mutate(clone), expected error substring | null (= must be valid)]
const SCHEMA_VECTORS = [
  ["valid config", () => {}, null],
  ["review_suite present", (c) => {
    c.review_suite = {
      suite_command: "pnpm test:ux",
      id_pattern: "<id>-",
      id_index: "docs/workflows.md",
      route_map: { "src/app/admin/**": ["a1", "a2"] },
    };
  }, null],
  ["empty lint allowed", (c) => { c.commands.lint = ""; }, null],
  ["empty routing lists allowed", (c) => {
    c.routing.security_routed = [];
    c.routing.do_not_touch = [];
  }, null],
  ["misspelled key", (c) => {
    c.routing.securty_routed = c.routing.security_routed;
    delete c.routing.security_routed;
  }, "unknown key"],
  ["unknown top-level key", (c) => { c.extra = 1; }, "unknown key 'extra'"],
  ["schema_version as string", (c) => { c.schema_version = "1"; }, "schema_version"],
  ["schema_version wrong number", (c) => { c.schema_version = 2; }, "schema_version"],
  ["missing required block", (c) => { delete c.backend; }, "required block 'backend'"],
  ["wrong type for tiers", (c) => { c.backend.tiers = "sol"; }, "array of strings"],
  ["bad approval_mode", (c) => { c.backend.approval_mode = "yolo"; }, "approval_mode"],
  ["empty tiers", (c) => { c.backend.tiers = []; }, "non-empty"],
  ["failover_tiers declared", (c) => { c.backend.failover_tiers = ["opus", "sonnet", "haiku"]; }, null],
  ["failover_tiers empty allowed", (c) => { c.backend.failover_tiers = []; }, null],
  ["failover_tiers wrong type", (c) => { c.backend.failover_tiers = "opus"; }, "array of strings"],
  ["failover_tiers non-string entry", (c) => { c.backend.failover_tiers = [1]; }, "array of strings"],
  ["empty test command", (c) => { c.commands.test = ""; }, "commands.test"],
  ["route_map value not an array", (c) => {
    c.review_suite = {
      suite_command: "x", id_pattern: "<id>-", id_index: "y",
      route_map: { "a/**": "a1" },
    };
  }, "route_map"],
  ["automation manual", (c) => { c.automation = { level: "manual" }; }, null],
  ["automation verdicts", (c) => { c.automation = { level: "verdicts" }; }, null],
  ["automation roundabout with cap", (c) => { c.automation = { level: "roundabout", max_fix_rounds: 3 }; }, null],
  ["automation absent is valid", (c) => { delete c.automation; }, null],
  ["automation bad level", (c) => { c.automation = { level: "yolo" }; }, "automation.level"],
  ["automation missing level", (c) => { c.automation = { max_fix_rounds: 2 }; }, "required field 'automation.level'"],
  ["automation unknown key", (c) => { c.automation = { level: "manual", turbo: true }; }, "unknown key 'automation.turbo'"],
  ["automation zero cap", (c) => { c.automation = { level: "roundabout", max_fix_rounds: 0 }; }, "integer >= 1"],
  ["automation string cap", (c) => { c.automation = { level: "roundabout", max_fix_rounds: "2" }; }, "integer >= 1"],
  ["automation highways", (c) => { c.automation = { level: "highways" }; }, null],
  ["automation legacy conveyor names the rename", (c) => { c.automation = { level: "conveyor" }; }, 'renamed to "roundabout"'],
  ["attention empty map", (c) => { c.routing.attention = {}; }, null],
  ["attention valid map", (c) => { c.routing.attention = { billing: ["src/billing/**"], schema: ["prisma/migrations/**"] }; }, null],
  ["attention not an object", (c) => { c.routing.attention = ["src/billing/**"]; }, "routing.attention"],
  ["attention category not an array", (c) => { c.routing.attention = { billing: "src/billing/**" }; }, "routing.attention"],
  ["attention non-string glob", (c) => { c.routing.attention = { billing: [1] }; }, "routing.attention"],
];

function runSchemaChecks() {
  let failures = 0;
  for (const [label, mutate, want] of SCHEMA_VECTORS) {
    const cfg = structuredClone(VALID_CONFIG);
    mutate(cfg);
    const errors = validateConfig(cfg);
    const ok = want === null ? errors.length === 0 : errors.some((e) => e.includes(want));
    if (!ok) {
      failures++;
      console.error(`FAIL schema[${label}]: got ${JSON.stringify(errors)}, expected ${
        want === null ? "no errors" : `an error containing ${JSON.stringify(want)}`}`);
    }
  }
  return failures;
}

// [command string, expected resolveTarget() result]
const TOKENIZER_VECTORS = [
  ["pnpm vitest run", { kind: "pm", runner: "pnpm", target: "vitest" }],
  ["npm run test", { kind: "pm", runner: "npm", target: "test" }],
  ["yarn test", { kind: "pm", runner: "yarn", target: "test" }],
  ["npx tsc --noEmit", { kind: "pm", runner: "npx", target: "tsc" }],
  ["bun run lint", { kind: "pm", runner: "bun", target: "lint" }],
  ["pnpm exec playwright test", { kind: "pm", runner: "pnpm", target: "playwright" }],
  ["cargo test", { kind: "bare", binary: "cargo" }],
  ["", { kind: "empty" }],
  ["pnpm", { kind: "pm", runner: "pnpm", target: null }],
];

function runTokenizerChecks() {
  let failures = 0;
  for (const [cmd, want] of TOKENIZER_VECTORS) {
    const got = resolveTarget(cmd);
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      failures++;
      console.error(`FAIL tokenizer(${JSON.stringify(cmd)}): got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
    }
  }
  return failures;
}

const SAMPLE_SPEC = `# TASK: sample
## Meta
- **Task ID**: DEMO.03
- **Parent plan**: docs/superpowers/plans/x.md
- **Model hint**: luna

## Files

### Touch
| Path | Action | Notes |
|------|--------|-------|
| \`src/lib/example.ts\` | modify | add X |
| \`src/lib/__tests__/example.test.ts\` | create | see Acceptance |

### Do NOT touch
- everything else
`;

function runParseChecks() {
  let failures = 0;
  const expect = (label, got, want) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      failures++;
      console.error(`FAIL ${label}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
    }
  };
  const spec = parseSpec(SAMPLE_SPEC);
  expect("spec.taskId", spec.taskId, "DEMO.03");
  expect("spec.modelHint", spec.modelHint, "luna");
  expect("spec.touch", spec.touch, ["src/lib/example.ts", "src/lib/__tests__/example.test.ts"]);
  expect("spec.fixRound", spec.fixRound, undefined);
  expect("spec.revert", spec.revert, []);
  const delta = parseSpec(SAMPLE_SPEC
    .replace("- **Model hint**", "- **Fix round**: 2\n- **Model hint**")
    .replace("### Do NOT touch", "### Revert\n| `src/extra.ts` | restore | undo |\n\n### Do NOT touch"));
  expect("delta.fixRound", delta.fixRound, "2");
  expect("delta.touch", delta.touch, spec.touch);
  expect("delta.revert", delta.revert, ["src/extra.ts"]);
  return failures;
}

// ---------------------------------------------------------------- selftest

function runSelftest() {
  let failures = runParseChecks() + runSchemaChecks() + runTokenizerChecks();
  for (const [pattern, p, expected] of MATCH_VECTORS) {
    const got = matchesPattern(pattern, p);
    if (got !== expected) {
      failures++;
      console.error(`FAIL match(${JSON.stringify(pattern)}, ${JSON.stringify(p)}) -> ${got}, expected ${expected}`);
    }
  }
  console.log(failures === 0
    ? `selftest OK (${MATCH_VECTORS.length} match vectors + ${SCHEMA_VECTORS.length} schema vectors + ${TOKENIZER_VECTORS.length} tokenizer vectors + parse checks)`
    : `selftest: ${failures} failure(s)`);
  process.exit(failures === 0 ? 0 : 2);
}

// ---------------------------------------------------------------- git

function git(...args) {
  // core.quotepath=false makes git print non-ASCII paths verbatim instead of
  // octal-escaped + quoted, so path classification sees the real names.
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], { encoding: "utf8" }).trimEnd();
}

// Raw variant for NUL-delimited (-z) plumbing: no trimEnd — a path may
// legitimately end in whitespace; callers split on NUL and drop the
// empty terminator token instead.
function gitz(...args) {
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], { encoding: "utf8" });
}

// `git status --porcelain -z` record stream → the path(s) each entry
// names. In -z format paths are verbatim (never C-quoted), and a
// rename/copy entry's ORIGINAL path arrives as its own NUL-terminated
// field after the entry — filenames with tabs, quotes, newlines, or a
// literal " -> " cannot corrupt the parse.
function statusPathsZ(out) {
  const tokens = out.split("\0");
  const paths = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;
    paths.push(normalizePath(entry.slice(3)));
    if (/[RC]/.test(entry.slice(0, 2)) && tokens[i + 1]) {
      paths.push(normalizePath(tokens[++i]));
    }
  }
  return paths;
}

// `git diff --name-status -z` record stream → every path named. Layout:
// status NUL path NUL, with a second path field for R/C records —
// renames/copies contribute both sides (§6.4).
function diffPathsZ(out) {
  const tokens = out.split("\0");
  const paths = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i++];
    if (!status) continue;
    const first = tokens[i++];
    if (first) paths.push(normalizePath(first));
    if (/^[RC]/.test(status)) {
      const second = tokens[i++];
      if (second) paths.push(normalizePath(second));
    }
  }
  return paths;
}

// SHA-256 of a spec or config with CRLF read as LF — the same rule
// syncIn applies, so an autocrlf checkout is never a change.
function eolHash(text) {
  return createHash("sha256").update(text.replaceAll("\r\n", "\n")).digest("hex");
}

// The repo root that owns .lanes/state: in a linked worktree, the MAIN
// working tree's root; in a normal repo, the toplevel itself. Baseline
// records must live outside the delegate's writable sandbox (design
// spec 2026-07-25-worktree-isolation §2).
function mainRepoRoot() {
  return path.resolve(git("rev-parse", "--git-common-dir"), "..");
}

// ---------------------------------------------------------------- baseline

// One baseline per task: the first gate creates the record, nothing
// overwrites it, and everything after is judged against it (design spec
// 2026-12-21-fix-round-baseline §3-§4).

function statePathFor(taskId) {
  return path.join(mainRepoRoot(), ".lanes", "state", `${taskId}.json`);
}

// null when the task has no record. A record that cannot be trusted
// throws — it is never treated as absent.
function readBaseline(taskId) {
  const statePath = statePathFor(taskId);
  const refuse = (why) => {
    throw new Error(`baseline record ${statePath} ${why} — recreate the worktree: `
      + `'worktree remove --task ${taskId}', then 'worktree create --spec <path>'`);
  };
  let record;
  try {
    record = JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    refuse("is unreadable");
  }
  if (record?.state_version !== 2) refuse("is not state_version 2");
  // Exact match: a case-insensitive filesystem hands T2's file to t2.
  if (record.task !== taskId) refuse(`belongs to task '${record.task}', not '${taskId}'`);
  // The audit verdict rests on these, so a wrong shape is not trusted either.
  const malformed = [
    ...["touch", "fix_rounds"].filter((k) => !Array.isArray(record[k])),
    ...["base_sha", "root", "spec_path", "spec_sha256", "config_sha256"].filter((k) => typeof record[k] !== "string"),
  ];
  if (malformed.length) refuse(`has a missing or wrong-shaped field (${malformed.join(", ")})`);
  return record;
}

// Tree paths compare by their real on-disk form; only win32 folds case.
function treePathKey(p) {
  const key = normalizePath(p);
  return process.platform === "win32" ? key.toLowerCase() : key;
}

// A tree's root relative to the main repo root, "." for the main tree.
function treeRootRel(root) {
  const rel = path.relative(fs.realpathSync.native(mainRepoRoot()), fs.realpathSync.native(root));
  return normalizePath(rel) || ".";
}

function isOwnWorktree(root, taskId) {
  return treePathKey(treeRootRel(root)) === treePathKey(`.lanes/worktrees/${taskId}`);
}

// A caller standing in <main>/.lanes/worktrees/<name> must be in that tree,
// and the tree must still resolve to <main>. A replaced .git would make the
// delegate's own files stand in for main's config, spec and records, and can
// misreport its top level (core.worktree), so what to expect comes from the
// cwd's real path, not from git. Run before trusting other git output (§4).
function assertStillWorktree() {
  // The outermost match: a delegate can nest a look-alike inside its tree.
  let tree = null;
  for (let dir = fs.realpathSync.native(process.cwd()); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const parent = path.dirname(dir);
    if (treePathKey(path.basename(parent)) === "worktrees"
        && treePathKey(path.basename(path.dirname(parent))) === ".lanes") tree = dir;
  }
  if (!tree) return;
  const main = path.dirname(path.dirname(path.dirname(tree)));
  const key = (p) => treePathKey(fs.realpathSync.native(p));
  let intact = false;
  try {
    intact = key(git("rev-parse", "--show-toplevel")) === key(tree) && key(mainRepoRoot()) === key(main);
  } catch {}
  if (!intact) {
    throw new Error(`the tree ${tree} is no longer a worktree of this repo (${main}) — `
      + `its .git leads elsewhere; recreate the worktree`);
  }
}

// git's output, or null when git itself says no (not merely failing to run).
function gitOrNull(...args) {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trimEnd();
  } catch (err) {
    if (typeof err.status !== "number") throw err;
    return null;
  }
}

// A task worktree's branch is what gets merged, so HEAD must be on it and it
// must exist: commits left there behind a detached HEAD would merge unseen.
function onTaskBranch(taskId) {
  const ref = `refs/heads/lanes/${taskId}`;
  return gitOrNull("symbolic-ref", "-q", "HEAD") === ref && gitOrNull("rev-parse", "-q", "--verify", ref) !== null;
}

// lstat of rel below root, taking no link on the way (a Windows junction is
// one): undefined if nothing is there, null if a level of rel is a link.
function lstatBelow(root, rel) {
  let p = root;
  let stat = null;
  for (const part of normalizePath(rel).split("/")) {
    p = path.join(p, part);
    try { stat = fs.lstatSync(p); } catch (err) {
      // ENOTDIR: a parent is now a file, so there is nothing here either.
      if (err.code === "ENOENT" || err.code === "ENOTDIR") return undefined;
      throw err;
    }
    if (stat.isSymbolicLink()) return null;
  }
  return stat;
}

// The text of the spec or config at rel below root; undefined if nothing is
// there, null if it is not a regular file or is reached through a link,
// neither of which is read.
function regularText(root, rel) {
  const stat = lstatBelow(root, rel);
  if (!stat) return stat;
  return stat.isFile() ? fs.readFileSync(path.join(root, rel), "utf8") : null;
}

// False when the tree's config is missing, not a regular file, behind a
// link, or differs.
function treeConfigMatches(root, sha) {
  try {
    const text = regularText(root, ".lanes/config.json");
    return typeof text === "string" && eolHash(text) === sha;
  } catch {
    return false;
  }
}

function mainConfigSha() {
  return eolHash(fs.readFileSync(path.join(mainRepoRoot(), ".lanes", "config.json"), "utf8"));
}

// Has the original spec's body changed? The tree must still hold it;
// main's copy counts only if there is one, and only the file itself is
// checked for being a link there.
function originalSpecDrift(state, root) {
  const drifted = (text) => text === null || eolHash(specBody(text)) !== state.spec_sha256;
  const inTree = regularText(root, state.spec_path);
  const mainCopy = path.join(mainRepoRoot(), state.spec_path);
  const inMain = regularText(path.dirname(mainCopy), path.basename(mainCopy));
  return inTree === undefined || drifted(inTree) || (inMain !== undefined && drifted(inMain));
}

// Is this path some task's original spec or gated delta? A spec that cannot
// be read names no Task ID, so the records are searched by path.
function isRecordedSpec(specPath) {
  const dir = path.join(mainRepoRoot(), ".lanes", "state");
  if (!fs.existsSync(dir)) return false;
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).some((f) => {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      return record.spec_path === specPath || record.fix_rounds.some((r) => r.path === specPath);
    } catch {
      return false; // another task's bad record; readBaseline judges this task's
    }
  });
}

// Changes into the recorded tree, wherever the caller stands. A directory
// that git no longer treats as that tree would be judged as its parent.
function enterBaselineRoot(state) {
  const root = path.resolve(mainRepoRoot(), state.root);
  const key = (p) => treePathKey(fs.realpathSync.native(p));
  let intact = false;
  try {
    process.chdir(root);
    intact = key(git("rev-parse", "--show-toplevel")) === key(root);
  } catch {}
  if (!intact) {
    throw new Error(`the recorded tree ${root} is missing or is no longer its own git worktree — `
      + `the task cannot be audited`);
  }
  assertStillWorktree();
  return root;
}

// The paths a task's own worktree may carry that are not its work. Compare
// them exactly and case-sensitively: matchAny reads * and ? as globs,
// ignores case, and matches everything beneath a literal.
function ownAllowlist(state) {
  return [state.spec_path, ".lanes/config.json", ...state.fix_rounds.map((r) => r.path)];
}

function submodulePaths() {
  if (!fs.existsSync(".gitmodules")) return [];
  const out = [];
  for (const m of fs.readFileSync(".gitmodules", "utf8").matchAll(/^\s*path\s*=\s*(.+)$/gm)) {
    out.push(normalizePath(m[1]));
  }
  return out;
}

// ---------------------------------------------------------------- gate

function gateFail(check, reason, details = {}) {
  console.log(JSON.stringify({ ok: false, check, reason, ...details }));
  process.exit(2);
}

// Fail-closed containment per PATH-MATCHING.md rule 5: resolve the deepest
// lstat-existing ancestor of p (following every intermediate symlink) and
// require it to stay inside the repo root. Unresolvable (e.g. dangling
// symlink) is a refusal, not a pass.
function resolvedInsideRepo(p, rootReal) {
  const lexists = (q) => { try { fs.lstatSync(q); return true; } catch { return false; } };
  let deepest = p;
  while (deepest && !lexists(deepest)) {
    const parent = path.dirname(deepest);
    if (parent === deepest) break;
    deepest = parent;
  }
  let real;
  try { real = normalizePath(fs.realpathSync(deepest)).toLowerCase(); }
  catch { return false; }
  return real === rootReal || real.startsWith(rootReal + "/");
}

// Path hygiene for one Touch or Revert entry (§6): it stays inside the tree
// and outside every submodule. Returns the normalized path.
function checkTreePath(table, entry, rootReal, submodules) {
  const p = normalizePath(entry);
  if (path.isAbsolute(p) || p.includes(":") || /(^|\/)\.\.(\/|$)/.test(p)) {
    gateFail("security_gate", `${table} path escapes the repo: ${entry}`);
  }
  const sub = matchAny(submodules, p);
  if (sub) gateFail("security_gate", `${table} path is inside submodule '${sub}': ${entry}`);
  if (!resolvedInsideRepo(p, rootReal)) {
    gateFail("security_gate", `${table} path resolves outside the repo (symlink escape or unresolvable): ${entry}`);
  }
  return p;
}

function runGate(specPathArg) {
  if (!specPathArg) { console.error("gate: --spec <path> required"); process.exit(1); }
  try { assertStillWorktree(); } catch (err) { gateFail("baseline_root", String(err.message || err)); }
  const root = git("rev-parse", "--show-toplevel");
  process.chdir(root);
  const rootReal = normalizePath(fs.realpathSync(root)).toLowerCase();

  let config;
  try { config = loadConfig(mainRepoRoot()); } catch (err) { gateFail("config", String(err.message || err)); }

  const specPath = normalizePath(specPathArg);
  const outside = () => gateFail("spec", `spec path is outside the repo: ${specPathArg}`);
  if (path.isAbsolute(specPath) || specPath.includes(":") || /(^|\/)\.\.(\/|$)/.test(specPath)) outside();
  const stat = lstatBelow(root, specPath);
  if (stat === undefined) gateFail("spec", `spec file not found: ${specPath}`);
  if (!stat?.isFile()) {
    const what = "not a regular file reached without a link";
    if (isRecordedSpec(specPath)) {
      gateFail("spec_changed", `the spec ${specPath} is ${what} — restore it, or recreate the worktree`);
    }
    gateFail("spec", `the spec is ${what}: ${specPath}`);
  }
  if (!resolvedInsideRepo(specPath, rootReal)) outside();
  const text = fs.readFileSync(specPath, "utf8");
  const spec = parseSpec(specBody(text));
  if (!spec.taskId) gateFail("spec", "spec has no '**Task ID**:' entry in Meta");
  if (!SAFE_ID.test(spec.taskId)) gateFail("spec", idError(spec.taskId));
  // Only a delta that reverts something may leave Touch empty (§5.2).
  const delta = isDeltaSpec(spec, specPath);
  if (!spec.touch.length && !(delta && spec.revert.length)) {
    gateFail("spec", "spec's Touch table is empty or unparseable");
  }

  // Routing law (§3.1 check 4): a keep-hinted spec never dispatches.
  if ((spec.modelHint || "").toLowerCase() === "keep") {
    gateFail("routing",
      `spec ${spec.taskId} is 'Model hint: keep' — security-routed work must go to a KEEP implementer, never DELEGATE`);
  }

  // A task worktree gates only its own ID, checked before the record
  // lookup: the delegate can write the spec, and a changed Task ID would
  // otherwise earn a fresh baseline (fix-round design §4).
  const own = isOwnWorktree(root, spec.taskId);
  if (!own && treePathKey(path.posix.dirname(treeRootRel(root))) === treePathKey(".lanes/worktrees")) {
    gateFail("baseline_root",
      `the worktree '${treeRootRel(root)}' may gate only the task it is named for, not ${spec.taskId}`);
  }

  // A delta is the FIX round of a task with its own worktree (§8): elsewhere
  // the delegate's uncommitted work cannot be told from anyone else's.
  if (delta && !own) {
    gateFail("fix_round",
      "FIX rounds need a worktree, and a delta spec is gated only in its task's own — "
      + "'worktree create --spec <original spec>' starts the task over in one");
  }

  let baseline;
  try { baseline = readBaseline(spec.taskId); } catch (err) { gateFail("baseline_record", String(err.message || err)); }
  // The round a delta stands for, and whether it still needs recording.
  let fixRound = 0;
  let newRound = null;

  if (baseline) {
    // Re-gate (fix-round design §4.2): same tree, HEAD, config and
    // contract as the first gate. Nothing here writes the record.
    if (treePathKey(treeRootRel(root)) !== treePathKey(baseline.root)) {
      gateFail("baseline_root",
        `task ${spec.taskId} was first gated in '${baseline.root}' — gate it from that tree, `
        + `or start the task over with 'worktree create --spec ${baseline.spec_path}'`);
    }
    if (own && !onTaskBranch(spec.taskId)) {
      gateFail("head_moved",
        `HEAD is not on lanes/${spec.taskId}, the branch that gets merged — park the task; a human runs, `
        + "in this worktree and in this order: 'git switch --detach', "
        + `'git reset --soft ${baseline.base_sha}', 'git switch lanes/${spec.taskId}', `
        + `'git reset --soft ${baseline.base_sha}' — this keeps the work and moves no other branch`);
    }
    if (git("rev-parse", "HEAD") !== baseline.base_sha) {
      gateFail("head_moved",
        `HEAD has moved from the baseline ${baseline.base_sha} — park the task; `
        + (own
          ? `a human runs 'git reset --soft ${baseline.base_sha}', which keeps the work where the audit can see it`
          : "this is not a task worktree, so a reset would rewrite your own branch; review "
            + `'git log ${baseline.base_sha}..HEAD' first, since a new baseline includes those commits, `
            + `then start the task over with 'worktree create --spec ${baseline.spec_path}'`));
    }
    if (mainConfigSha() !== baseline.config_sha256 || !treeConfigMatches(root, baseline.config_sha256)) {
      gateFail("config_changed",
        ".lanes/config.json differs from the one this task was first gated with — restore it, or recreate the worktree");
    }
    if (originalSpecDrift(baseline, root)) {
      gateFail("spec_changed",
        `the original spec ${baseline.spec_path} changed or is missing since the first gate — `
        + "restore it, or recreate the worktree");
    }
    const changed = baseline.fix_rounds.filter((r) => deltaTampered(baseline, root, r));
    if (changed.length) {
      // The submitted latest delta, edited, is refused as a bad delta (§5).
      const latest = baseline.fix_rounds.at(-1);
      const submitted = delta && changed[0] === latest && specPath === latest.path;
      gateFail(submitted ? "spec" : "spec_changed",
        `the gated delta ${changed[0].path} changed or is missing — restore it, or recreate the worktree`);
    }
    if (delta) {
      // §5.1: marker, name and directory agree; rounds are taken in order
      // and a gated one never changes.
      const rounds = baseline.fix_rounds;
      const next = rounds.length + 1;
      if (!/^[1-9]\d*$/.test(spec.fixRound ?? "")) {
        gateFail("spec", `a delta spec needs '- **Fix round**: <n>' in Meta, numbered from 1; the next is ${next}`);
      }
      fixRound = Number(spec.fixRound);
      const expected = path.posix.join(normalizePath(config.pipeline.tasks_dir), `${spec.taskId}.fix-${fixRound}.md`);
      if (specPath !== expected) {
        gateFail("spec", `the delta for fix round ${fixRound} must be ${expected}, not ${specPath}`);
      }
      const sha256 = eolHash(text);
      const repeat = fixRound === rounds.length && rounds.at(-1).sha256 === sha256;
      if (!repeat && fixRound !== next) {
        gateFail("spec",
          `fix round ${fixRound} is not open — a gated delta never changes; the next round is ${next}`);
      }
      const extra = touchSubsetError(spec.touch, baseline.touch);
      if (extra !== null) {
        gateFail("spec", `delta Touch entry '${extra}' is not within the original spec's Touch list`);
      }
      if (!repeat) newRound = { round: fixRound, path: specPath, sha256, gated_at: new Date().toISOString() };
    } else if (treePathKey(fs.realpathSync.native(specPath)) !== treePathKey(fs.realpathSync.native(baseline.spec_path))) {
      gateFail("spec", `task ${spec.taskId} was first gated with ${baseline.spec_path}, not ${specPath}`);
    }
  } else {
    if (delta) {
      gateFail("spec", `task ${spec.taskId} has no baseline — gate its original spec before any delta`);
    }
    if (own && !onTaskBranch(spec.taskId)) {
      gateFail("head_moved",
        `HEAD is not on lanes/${spec.taskId}, the branch that gets merged — a human runs `
        + `'git switch lanes/${spec.taskId}'`);
    }
    if (treeRootRel(root) !== "." && !treeConfigMatches(root, mainConfigSha())) {
      const what = lstatBelow(root, CONFIG_PATH) === undefined
        ? "is missing, so it can't match the main repo's"
        : "differs from the main repo's";
      gateFail("config_changed",
        `this tree's .lanes/config.json ${what} — start the task over with 'worktree create --spec ${specPath}'`);
    }
  }

  if (!delta && spec.revert.length) {
    gateFail("spec", "only a delta spec may have a Revert table");
  }

  // Uncommitted work. In the task's own worktree a first gate allows only
  // what 'worktree create' puts there, and a re-gate carries anything.
  // Elsewhere: clean except the pipeline allowlist (§3.1 check 2, §2 decision 3).
  const uncommitted = statusPathsZ(gitz("status", "--porcelain", "-z", "--untracked-files=all"));
  if (!(own && baseline)) {
    const allowed = own
      ? (p) => [specPath, ".lanes/config.json"].includes(p)
      : (p) => matchAny([".lanes", config.pipeline.tasks_dir, config.pipeline.plans_dir, config.pipeline.ledger], p);
    const dirty = uncommitted.filter((p) => !allowed(p));
    if (dirty.length) {
      gateFail("clean_baseline",
        // On a re-gate, committing would only move HEAD.
        baseline
          ? "working tree is not clean, and here the delegate's work can't be told from anyone else's. "
            + `FIX rounds need a worktree: 'worktree create --spec ${specPath}'`
          : "working tree is not clean — commit or stash these before dispatching so every post-task diff is attributable to the delegate",
        { dirty });
    }
  }

  // Security gate + path hygiene on every Touch path (§3.1 check 5, §6).
  const submodules = submodulePaths();
  for (const t of spec.touch) {
    const p = checkTreePath("Touch", t, rootReal, submodules);
    for (const [list, patterns] of [["security_routed", config.routing.security_routed], ["do_not_touch", config.routing.do_not_touch]]) {
      const hit = matchAny(patterns, p);
      if (hit) {
        gateFail("security_gate",
          `Touch path '${t}' matches ${list} pattern '${hit}' — this task must be routed KEEP, not dispatched`,
          { path: p, list, pattern: hit });
      }
    }
  }

  // Revert paths get the same hygiene on every gate: a link can be planted
  // between gates, and restoring through it would write outside the tree.
  for (const entry of spec.revert) checkTreePath("Revert", entry, rootReal, submodules);

  // Revert (fix-round design §5.2): each path is out of scope in the
  // cumulative audit right now. A repeat gate skips this, since the file may
  // already be restored. The submitted delta counts as recorded, so it can't
  // name itself.
  if (newRound && spec.revert.length) {
    const outOfScope = buildAuditReport({ ...baseline, fix_rounds: [...baseline.fix_rounds, newRound] }, config)
      .out_of_scope;
    const bad = spec.revert.find((entry) => !outOfScope.includes(normalizePath(entry)));
    if (bad !== undefined) {
      gateFail("spec", `Revert path '${bad}' is refused — only a file that is currently out of scope can be reverted`,
        { path: normalizePath(bad) });
    }
  }

  // Record the baseline (scope-gate design §5), once. The filename is the
  // ID verbatim — safe because SAFE_ID was enforced above. "wx" so that even
  // a race cannot replace a record. A new fix round is the only later change.
  const state = baseline ?? {
    state_version: 2,
    task: spec.taskId,
    spec_path: specPath,
    spec_sha256: eolHash(specBody(text)),
    spec_appendix_sha256: eolHash(specAppendix(text)),
    touch: spec.touch.map(normalizePath),
    base_sha: git("rev-parse", "HEAD"),
    root: treeRootRel(root),
    config_sha256: mainConfigSha(),
    dispatched_at: new Date().toISOString(),
    fix_rounds: [],
  };
  const statePath = statePathFor(spec.taskId);
  if (!baseline) {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n", { flag: "wx" });
  } else if (newRound) {
    state.fix_rounds.push(newRound);
    fs.writeFileSync(`${statePath}.tmp`, JSON.stringify(state, null, 2) + "\n");
    fs.renameSync(`${statePath}.tmp`, statePath);
  }
  const carried = own ? uncommitted.filter((p) => !ownAllowlist(state).includes(p)).sort() : [];
  console.log(JSON.stringify({ ok: true, task: spec.taskId, base_sha: state.base_sha, state_path: statePath,
    regate: Boolean(baseline), fix_round: fixRound, carried }));
}

// ---------------------------------------------------------------- audit

const CONFIG_PATH = ".lanes/config.json";

// The text of a git blob such as ":path" or "<sha>:path", null if absent.
function blobText(ref) {
  try {
    return execFileSync("git", ["show", ref], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (err) {
    if (err.status !== 128) throw err;
    return null;
  }
}

// The mode of the index entry at exactly rel, null if there is none.
function stagedMode(rel) {
  const entry = gitz("ls-files", "-s", "-z", "--", `:(literal)${rel}`).split("\0")
    .find((e) => e.slice(e.indexOf("\t") + 1) === rel);
  return entry ? entry.split(" ")[0] : null;
}

// Does the index hold something other than what was recorded (the hash of
// the part of the file that pick returns) or the whole file at base_sha? A
// tampered copy must not hide behind a restored one (§6.2, §6.3). A staged
// link or submodule is never what was recorded.
function stagedTampered(state, rel, sha, pick = (text) => text) {
  const mode = stagedMode(rel);
  if (mode && !mode.startsWith("100")) return true;
  const staged = blobText(`:${rel}`);
  if (staged !== null && eolHash(pick(staged)) === sha) return false;
  const base = blobText(`${state.base_sha}:${rel}`);
  if (staged === null || base === null) return staged !== base;
  return eolHash(staged) !== eolHash(base);
}

// Has the task tree's config been changed, in the working copy or in the
// index?
function treeConfigTampered(state, root) {
  return !treeConfigMatches(root, state.config_sha256) || stagedTampered(state, CONFIG_PATH, state.config_sha256);
}

// Has a gated delta changed or gone? It need not be in the index at all.
function deltaTampered(state, root, round) {
  const text = regularText(root, round.path);
  return typeof text !== "string" || eolHash(text) !== round.sha256
    || (stagedMode(round.path) !== null && stagedTampered(state, round.path, round.sha256));
}

// Has the original spec or any gated delta changed?
function specTampered(state, root) {
  return originalSpecDrift(state, root)
    || stagedTampered(state, state.spec_path, state.spec_sha256, specBody)
    || state.fix_rounds.some((r) => deltaTampered(state, root, r));
}

// The cumulative audit of everything since the baseline, against the
// original Touch list (§6). Assumes the cwd is the recorded root.
function buildAuditReport(state, config) {
  const root = process.cwd();
  const own = isOwnWorktree(root, state.task);
  // Null on an unborn HEAD, which a deleted task branch leaves behind.
  const head = gitOrNull("rev-parse", "-q", "--verify", "HEAD");

  // All four surfaces (§3.2): committed, staged, unstaged, untracked.
  const changed = new Set();
  const collect = (out) => { for (const p of diffPathsZ(out)) changed.add(p); };
  if (head) collect(gitz("diff", "--name-status", "-z", `${state.base_sha}..HEAD`));
  collect(gitz("diff", "--name-status", "-z", "--cached", ...(head ? [] : [state.base_sha])));
  collect(gitz("diff", "--name-status", "-z"));
  for (const p of gitz("ls-files", "--others", "--exclude-standard", "-z").split("\0")) {
    if (p) changed.add(normalizePath(p));
  }

  // Commits past the base, from HEAD and from the branch that gets merged.
  const branch = `refs/heads/lanes/${state.task}`;
  const tips = [head, own && gitOrNull("rev-parse", "-q", "--verify", branch)].filter(Boolean);

  const original = regularText(root, state.spec_path);
  const report = {
    task: state.task,
    base_sha: state.base_sha,
    spec_modified: specTampered(state, root),
    spec_appendix_modified: typeof original === "string"
      && eolHash(specAppendix(original)) !== state.spec_appendix_sha256,
    main_config_changed: mainConfigSha() !== state.config_sha256,
    branch_changed: own && !onTaskBranch(state.task),
    // The gate's own test. Behind the base there are no commits to list, yet
    // merging the branch would bring nothing in.
    head_moved: head !== state.base_sha,
    commits_past_base: tips.length ? git("rev-list", ...tips, `^${state.base_sha}`).split("\n").filter(Boolean) : [],
    in_scope: [], out_of_scope: [], forbidden: [], allowlisted: [],
  };

  // Config runs before the allowlist and overrides Touch.
  if (treeConfigTampered(state, root)) {
    report.forbidden.push({ path: CONFIG_PATH, list: "enforcement_config", pattern: CONFIG_PATH });
    changed.delete(CONFIG_PATH);
  }

  const allowed = own
    ? (p) => ownAllowlist(state).includes(p)
    : (p) => matchAny([".lanes", config.pipeline.tasks_dir, config.pipeline.plans_dir, config.pipeline.ledger], p);
  for (const p of [...changed].sort()) {
    // A case variant overwrites the real config on Windows and macOS (§6.2).
    if (p !== CONFIG_PATH && p.toLowerCase() === CONFIG_PATH) {
      report.forbidden.push({ path: p, list: "enforcement_config", pattern: CONFIG_PATH });
      continue;
    }
    // Deny beats allow (§6.7): forbidden wins even over the pipeline allowlist.
    const secHit = matchAny(config.routing.security_routed, p);
    const dntHit = secHit ? null : matchAny(config.routing.do_not_touch, p);
    if (secHit || dntHit) {
      report.forbidden.push({ path: p, list: secHit ? "security_routed" : "do_not_touch", pattern: secHit || dntHit });
    } else if (allowed(p)) {
      report.allowlisted.push(p);
    } else if (matchAny(state.touch, p)) {
      report.in_scope.push(p);
    } else {
      report.out_of_scope.push(p);
    }
  }
  report.verdict =
    (report.forbidden.length || report.out_of_scope.length || report.commits_past_base.length
      || report.branch_changed || report.head_moved || report.spec_modified || report.main_config_changed)
      ? "violations" : "clean";
  return report;
}

function runAudit(taskIdArg) {
  if (!taskIdArg) { console.error("audit: --task <id> required"); process.exit(1); }
  const refuse = (error) => {
    console.log(JSON.stringify({ task: taskIdArg, verdict: "violations", error }));
    process.exit(2);
  };
  if (!SAFE_ID.test(taskIdArg)) refuse(idError(taskIdArg));

  let report;
  try {
    // Before any record is read: called from inside a detached tree, the
    // record found would be the delegate's.
    assertStillWorktree();
    const state = readBaseline(taskIdArg);
    if (!state) refuse(`no baseline state at ${statePathFor(taskIdArg)} — was this task dispatched through the gate?`);
    enterBaselineRoot(state);
    report = buildAuditReport(state, loadConfig(mainRepoRoot()));
  } catch (err) {
    refuse(String(err.message || err));
  }
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.verdict === "clean" ? 0 : 2);
}

// ---------------------------------------------------------------- attention

// Deterministic attention-topic query (design spec
// 2026-07-25-highways-streams §2.2): which routing.attention categories
// does this spec's Touch list match? Informational — exit 0 with or
// without matches; the roundabout/highway procedures park a task on any
// match instead of re-implementing glob matching in prose.
function runAttention(specPathArg) {
  if (!specPathArg) { console.error("attention: --spec <path> required"); process.exit(1); }
  const root = git("rev-parse", "--show-toplevel");
  process.chdir(root);
  let config;
  try { config = loadConfig(mainRepoRoot()); } catch (err) {
    console.log(JSON.stringify({ ok: false, check: "attention", reason: String(err.message || err) }));
    process.exit(2);
  }
  const specPath = normalizePath(specPathArg);
  if (!fs.existsSync(specPath)) {
    console.log(JSON.stringify({ ok: false, check: "attention", reason: `spec file not found: ${specPath}` }));
    process.exit(2);
  }
  const spec = parseSpec(specBody(fs.readFileSync(specPath, "utf8")));
  if (!spec.touch.length) {
    console.log(JSON.stringify({ ok: false, check: "attention", reason: "spec's Touch table is empty or unparseable" }));
    process.exit(2);
  }
  const matches = {};
  for (const [category, patterns] of Object.entries(config.routing.attention)) {
    const hits = spec.touch.map(normalizePath).filter((p) => matchAny(patterns, p));
    if (hits.length) matches[category] = hits;
  }
  console.log(JSON.stringify({ matches }));
}

// ---------------------------------------------------------------- doctor

const PM_RUNNERS = new Set(["pnpm", "npm", "yarn", "bun", "npx"]);

// "pnpm vitest run" → {kind:"pm", runner:"pnpm", target:"vitest"};
// "npm run test" → target "test"; "cargo test" → {kind:"bare", binary:"cargo"}.
function resolveTarget(cmd) {
  const tokens = String(cmd).trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return { kind: "empty" };
  if (PM_RUNNERS.has(tokens[0])) {
    const target = (tokens[1] === "run" || tokens[1] === "exec") ? tokens[2] : tokens[1];
    return { kind: "pm", runner: tokens[0], target: target ?? null };
  }
  return { kind: "bare", binary: tokens[0] };
}

function onPath(bin) {
  const exts = process.platform === "win32"
    ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";")
    : [];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of ["", ...exts]) {
      try { if (fs.statSync(path.join(dir, bin + ext)).isFile()) return true; } catch {}
    }
  }
  return false;
}

const RANK = { pass: 0, warn: 1, fail: 2 };
function worst(a, b) { return RANK[a] >= RANK[b] ? a : b; }

// Workflow IDs from a coverage index (review_suite.id_index): every
// Markdown table row whose first cell is an ID token and whose second
// cell names a file (a path separator or an extension). Header and
// separator rows fail the second-cell test on their own. Backticks
// around cells are stripped; IDs are deduplicated case-insensitively.
function coverageIds(text) {
  const ids = [];
  const seen = new Set();
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith("|")) continue;
    const cells = t.replace(/^\|/, "").replace(/\|$/, "").split("|")
      .map((c) => c.trim().replace(/^`/, "").replace(/`$/, ""));
    if (cells.length < 2) continue;
    const [id, spec] = cells;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) continue;
    if (!/[\\/]|\.[A-Za-z0-9]+$/.test(spec)) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    ids.push(id);
  }
  return ids;
}

// Health report (design spec §4). Exit 0 iff no check failed; warns never
// block. Checks 2 and 4 are the same code paths the gate itself runs —
// the doctor previews exactly what the gate will enforce.
function runDoctor() {
  const root = git("rev-parse", "--show-toplevel");
  process.chdir(root);
  const checks = {};

  // Check 1 — schema (§4.1): loadConfig succeeding IS the check.
  let config = null;
  try {
    config = loadConfig();
    checks.schema = { status: "pass" };
  } catch (err) {
    checks.schema = { status: "fail", reason: String(err.message || err) };
    for (const c of ["globs", "commands", "baseline", "hook_gate", "review_coverage", "worktree_acl"]) {
      checks[c] = { status: "fail", reason: "skipped — config did not load" };
    }
  }

  // Check 1b — config tracked. config.json is the pipeline definition
  // and belongs in history; a repo that ignores all of .lanes/ hands
  // every clone and worktree a project with no pipeline. Only state/
  // and worktrees/ are runtime (/lanes-init writes a .lanes/.gitignore
  // naming exactly those). Warn, never fail — the gate doesn't need it.
  let configTracked = false;
  try { configTracked = git("ls-files", "--", ".lanes/config.json").trim() !== ""; } catch {}
  checks.config_tracked = configTracked
    ? { status: "pass" }
    : {
        status: "warn",
        reason: ".lanes/config.json is not tracked by git — clones and worktrees lose the pipeline definition; commit it, with a .lanes/.gitignore listing state/ and worktrees/ so the runtime directories stay out (/lanes-init writes one)",
      };

  if (config) {
    // Check 2 — glob preview (§4.2): every routing pattern against the
    // tracked tree, using the one true matcher. Zero matches = warn (a
    // not-yet-created path is legitimate); malformed pattern = fail.
    const tracked = gitz("ls-files", "-z").split("\0").filter(Boolean).map(normalizePath);
    const patterns = [
      ...config.routing.security_routed.map((p) => ["routing.security_routed", p]),
      ...config.routing.do_not_touch.map((p) => ["routing.do_not_touch", p]),
      ...Object.keys(config.review_suite?.route_map ?? {}).map((p) => ["review_suite.route_map", p]),
      ...Object.entries(config.routing.attention).flatMap(([cat, globs]) =>
        globs.map((p) => [`routing.attention.${cat}`, p])),
    ];
    let globStatus = "pass";
    const preview = [];
    for (const [list, pattern] of patterns) {
      const norm = normalizePath(pattern);
      if (path.isAbsolute(norm) || norm.includes(":") || /(^|\/)\.\.(\/|$)/.test(norm)) {
        preview.push({ list, pattern, error: "malformed pattern — absolute path, drive letter, or '..' segment" });
        globStatus = worst(globStatus, "fail");
        continue;
      }
      const matches = tracked.filter((f) => matchesPattern(pattern, f));
      preview.push({ list, pattern, matches: matches.length, sample: matches.slice(0, 5) });
      if (!matches.length) globStatus = worst(globStatus, "warn");
    }
    checks.globs = { status: globStatus, patterns: preview };

    // Check 3 — command resolution (§4.3) against the manifest at
    // app_subdir (commands are stored without command_prefix). Resolution
    // order: manifest scripts → dependency names → node_modules/.bin →
    // warn. Unresolvable is a warn, never a fail — the manifest cannot
    // prove every valid command wrong.
    const appDir = config.project.app_subdir || ".";
    const manifestPath = normalizePath(path.join(appDir, "package.json"));
    let manifest = null;
    if (fs.existsSync(manifestPath)) {
      try { manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")); } catch { manifest = null; }
    }
    const known = new Set([
      ...Object.keys(manifest?.scripts ?? {}),
      ...Object.keys(manifest?.dependencies ?? {}),
      ...Object.keys(manifest?.devDependencies ?? {}),
    ]);
    let cmdStatus = "pass";
    const resolved = [];
    for (const [name, cmd] of Object.entries(config.commands)) {
      const t = resolveTarget(cmd);
      let entry;
      if (t.kind === "empty") {
        entry = { command: name, status: "pass", note: "no such step (empty string)" };
      } else if (t.kind === "pm") {
        if (!manifest) {
          entry = { command: name, status: "warn", note: `no readable manifest at ${manifestPath}` };
        } else if (!t.target) {
          entry = { command: name, status: "warn", note: `'${cmd}' names no script or binary after '${t.runner}'` };
        } else if (known.has(t.target)) {
          entry = { command: name, status: "pass", resolved: t.target };
        } else if (["", ".cmd", ".ps1"].some((ext) =>
            fs.existsSync(path.join(appDir, "node_modules", ".bin", t.target + ext)))) {
          entry = { command: name, status: "pass", resolved: `node_modules/.bin/${t.target}` };
        } else {
          entry = { command: name, status: "warn", note: `'${t.target}' not in ${manifestPath} scripts or dependencies` };
        }
      } else {
        entry = onPath(t.binary)
          ? { command: name, status: "pass", resolved: t.binary }
          : { command: name, status: "warn", note: `'${t.binary}' not found on PATH` };
      }
      cmdStatus = worst(cmdStatus, entry.status);
      resolved.push(entry);
    }
    checks.commands = { status: cmdStatus, commands: resolved };

    // Check 4 — clean baseline (§4.4): the gate's clean-tree check,
    // standalone. Any dirty path outside the pipeline allowlist = fail.
    const allowlist = [".lanes", config.pipeline.tasks_dir, config.pipeline.plans_dir, config.pipeline.ledger];
    const dirty = [];
    for (const p of statusPathsZ(gitz("status", "--porcelain", "-z", "--untracked-files=all"))) {
      if (!matchAny(allowlist, p)) dirty.push(p);
    }
    checks.baseline = dirty.length
      ? { status: "fail", reason: "working tree is not clean — commit or stash before dispatching", dirty }
      : { status: "pass" };

    // Check 5 — hook gate lockstep. The dispatch gate is a PreToolUse
    // hook whose matcher is a static string in the PLUGIN's hooks.json;
    // it cannot follow this repo's config at runtime. If the configured
    // dispatch tool has no matcher there, every dispatch would run
    // WITHOUT the deterministic gate — the exact failure a backend swap
    // that edits config but forgets hooks.json produces. Fail, not warn.
    try {
      const hooksPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "hooks", "hooks.json");
      const matchers = (JSON.parse(fs.readFileSync(hooksPath, "utf8")).hooks?.PreToolUse ?? [])
        .map((h) => h.matcher);
      checks.hook_gate = matchers.includes(config.backend.dispatch_tool)
        ? { status: "pass", matcher: config.backend.dispatch_tool }
        : {
            status: "fail",
            reason: `backend.dispatch_tool '${config.backend.dispatch_tool}' has no PreToolUse matcher in the plugin's hooks/hooks.json (matchers: ${matchers.join(", ") || "none"}) — dispatches would run without the deterministic gate; a second backend requires updating hooks/hooks.json too`,
          };
    } catch (err) {
      checks.hook_gate = { status: "fail", reason: `cannot read the plugin's hooks/hooks.json: ${String((err && err.message) || err)}` };
    }

    // Check 6 — review-suite coverage. The reviewer runs the workflow
    // IDs that review_suite.route_map names for the touched paths; an ID
    // present in the coverage index (review_suite.id_index) but absent
    // from every route_map entry can never be selected, so its workflow
    // silently goes unreviewed. Warn, never fail — which IDs a path
    // should trigger is the config owner's call.
    if (config.review_suite) {
      const idx = normalizePath(config.review_suite.id_index);
      if (!fs.existsSync(idx)) {
        checks.review_coverage = { status: "warn", reason: `review_suite.id_index not found: ${idx}` };
      } else {
        const ids = coverageIds(fs.readFileSync(idx, "utf8"));
        const mapped = new Set(Object.values(config.review_suite.route_map).flat().map((s) => s.toLowerCase()));
        const unmapped = ids.filter((id) => !mapped.has(id.toLowerCase()));
        if (!ids.length) {
          checks.review_coverage = { status: "warn", reason: `no coverage-table rows (| <id> | <spec path> |) found in ${idx}` };
        } else if (unmapped.length) {
          checks.review_coverage = {
            status: "warn",
            reason: `${unmapped.length} of ${ids.length} suite IDs in ${idx} appear in no review_suite.route_map entry — the reviewer can never select them`,
            ids: ids.length,
            unmapped,
          };
        } else {
          checks.review_coverage = { status: "pass", ids: ids.length };
        }
      }
    } else {
      checks.review_coverage = { status: "pass", note: "no review_suite block" };
    }

    // Check 7 — worktree ACL (win32 only). The DELEGATE backend's sandbox
    // runs without the owner's token; when BUILTIN\Users lacks Modify on
    // the worktree it cannot write existing files and every round comes
    // back BLOCKED on a write denial. A grant on .lanes is inherited by
    // every worktree created beneath it. Warn and name the fix — the
    // doctor never changes ACLs.
    if (process.platform !== "win32") {
      checks.worktree_acl = { status: "pass", note: "not applicable (win32 only)" };
    } else {
      const probe = fs.existsSync(".lanes/worktrees") ? ".lanes/worktrees" : ".lanes";
      const fix = 'icacls .lanes /grant "*S-1-5-32-545:(OI)(CI)M"';
      try {
        const out = execFileSync("icacls", [probe], { encoding: "utf8", timeout: 15_000 });
        const users = out.split(/\r?\n/).filter((l) => /BUILTIN\\Users:|S-1-5-32-545:/i.test(l));
        const modify = users.some((l) => /\((?:[A-Z]+,)*(?:M|F)(?:,[A-Z]+)*\)/.test(l));
        if (modify) {
          checks.worktree_acl = { status: "pass", probe };
        } else if (!users.length) {
          checks.worktree_acl = { status: "warn", probe, reason: `no BUILTIN\\Users entry recognized in the ACL of ${probe} (non-English locale?) — if DELEGATE rounds come back BLOCKED on write denial, run: ${fix}` };
        } else {
          checks.worktree_acl = { status: "warn", probe, reason: `BUILTIN\\Users has no Modify right on ${probe} — the DELEGATE sandbox cannot write inside worktrees (rounds come back BLOCKED on write denial); grant it once, inherited by every worktree: ${fix}` };
        }
      } catch (err) {
        checks.worktree_acl = { status: "warn", probe, reason: `icacls probe failed: ${String((err && err.message) || err).split("\n")[0]}` };
      }
    }
  }

  const failed = Object.values(checks).some((c) => c.status === "fail");
  // Informational only (design specs 2026-07-25-roundabout-automation §6,
  // 2026-07-25-highways-streams §2.2): declared trust level and attention
  // categories are reported, never judged — not checks.
  console.log(JSON.stringify(
    {
      verdict: failed ? "not_safe" : "ok",
      automation: config ? config.automation : null,
      attention: config ? Object.keys(config.routing.attention) : null,
      failover_tiers: config ? config.backend.failover_tiers : null,
      checks,
    },
    null, 2));
  process.exit(failed ? 2 : 0);
}

// ---------------------------------------------------------------- worktree

// Controller-owned per-task isolation (design spec
// 2026-07-25-worktree-isolation §3-§4). Fixed conventions: worktree at
// .lanes/worktrees/<task>, branch lanes/<task>, ignored via
// .git/info/exclude (repo-local — never a tracked-file edit).

function wtFail(reason, details = {}) {
  console.log(JSON.stringify({ ok: false, check: "worktree", reason, ...details }));
  process.exit(2);
}

function ensureExcluded(root) {
  const excl = path.join(root, ".git", "info", "exclude");
  let text = "";
  try { text = fs.readFileSync(excl, "utf8"); } catch {}
  if (!text.split(/\r?\n/).includes(".lanes/worktrees/")) {
    fs.mkdirSync(path.dirname(excl), { recursive: true });
    fs.writeFileSync(excl, text + (text === "" || text.endsWith("\n") ? "" : "\n") + ".lanes/worktrees/\n");
  }
}

// Registered worktree paths, normalized for comparison (case-folded —
// Windows paths compare case-insensitively, and git prints the case it
// was given).
function isRegisteredWorktree(wtPath) {
  const target = normalizePath(path.resolve(wtPath)).toLowerCase();
  return git("worktree", "list", "--porcelain")
    .split(/\r?\n/)
    .filter((l) => l.startsWith("worktree "))
    .map((l) => normalizePath(l.slice("worktree ".length)).toLowerCase())
    .includes(target);
}

// An empty, unregistered directory at a worktree path is a leftover
// shell, not a worktree: on Windows `git worktree remove` deletes the
// checkout's contents but leaves the top-level folder behind, and a
// bare existsSync check would then refuse to re-create the same task
// id (a rerun, a FIX round). Delete it; report whether we did.
function clearEmptyShell(wtPath) {
  let entries;
  try { entries = fs.readdirSync(wtPath); } catch { return false; } // absent, or not a directory
  if (entries.length || isRegisteredWorktree(wtPath)) return false;
  fs.rmdirSync(wtPath);
  return true;
}

// Snapshot dispatch inputs from the MAIN working tree into a worktree,
// overwriting the checkout's committed versions when they differ — the
// operator's current spec/config always win over stale committed
// copies. Line-ending-only differences are NOT staleness: an autocrlf
// checkout legitimately differs from the main tree by CRLF, and copying
// over it would dirty the worktree and block its clean removal. (The
// gate and audit take their rules from the main tree's config, but they
// also hash the worktree's copy, which must match the recorded config.)
function syncIn(srcRel, destAbs) {
  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  const eol = (p) => fs.readFileSync(p, "utf8").replaceAll("\r\n", "\n");
  if (!fs.existsSync(destAbs) || eol(srcRel) !== eol(destAbs)) {
    fs.copyFileSync(srcRel, destAbs);
  }
}

// Resolve a --base ref to a commit, fail-closed (design spec
// 2026-07-25-highways-streams §4: task branches cut from the stream
// branch, stream branches from the run's base commit).
function resolveBase(baseArg) {
  const ref = baseArg ?? "HEAD";
  try { return git("rev-parse", "--verify", `${ref}^{commit}`); }
  catch { wtFail(`--base does not name a commit: ${ref}`); }
}

function runWorktreeCreate(specPathArg, baseArg) {
  if (!specPathArg) { console.error("worktree create: --spec <path> required"); process.exit(1); }
  const root = git("rev-parse", "--show-toplevel");
  process.chdir(root);
  if (path.resolve(mainRepoRoot()) !== path.resolve(root)) {
    wtFail("worktree create must run from the main working tree, not a linked worktree");
  }
  try { loadConfig(); } catch (err) { wtFail(String(err.message || err)); }
  const specPath = normalizePath(specPathArg);
  if (!fs.existsSync(specPath)) wtFail(`spec file not found: ${specPath}`);
  const spec = parseSpec(specBody(fs.readFileSync(specPath, "utf8")));
  if (!spec.taskId) wtFail("spec has no '**Task ID**:' entry in Meta");
  if (!SAFE_ID.test(spec.taskId)) wtFail(idError(spec.taskId));
  if (isDeltaSpec(spec, specPath)) {
    wtFail(`${specPath} is a delta spec — only the original spec starts a task`);
  }
  const taskFile = spec.taskId;
  const branch = `lanes/${taskFile}`;
  const wtPath = `.lanes/worktrees/${taskFile}`;
  clearEmptyShell(wtPath);
  if (fs.existsSync(wtPath)) {
    wtFail(`worktree already exists: ${wtPath} — run 'worktree remove --task ${spec.taskId}' first`);
  }
  if (git("branch", "--list", branch).trim()) {
    wtFail(`branch already exists: ${branch} — integrate or delete it first`);
  }
  ensureExcluded(root);
  const base_sha = resolveBase(baseArg);
  // A new worktree starts the task over (fix-round design §7): its old
  // baseline goes, unread, so a record that cannot be read goes too.
  const statePath = statePathFor(spec.taskId);
  try {
    fs.rmSync(statePath, { force: true });
  } catch (err) {
    wtFail(`cannot delete the old baseline record ${statePath}: ${err.message}`);
  }
  git("worktree", "add", wtPath, "-b", branch, base_sha);
  syncIn(specPath, path.join(wtPath, specPath));
  syncIn(path.join(".lanes", "config.json"), path.join(wtPath, ".lanes", "config.json"));
  console.log(JSON.stringify({ ok: true, task: spec.taskId, path: wtPath, branch, base_sha }));
}

// Stream worktrees (design spec 2026-07-25-highways-streams §4): the
// per-stream working tree a highway run merges task branches into.
// Fixed conventions: worktree at .lanes/worktrees/stream-<id>, branch
// highway/<id>. The id "integration" is reserved in the stream MAP for
// the run's integration worktree — this subcommand creates it like any
// other stream.
function runWorktreeCreateStream(streamIdArg, baseArg) {
  if (!streamIdArg) { console.error("worktree create: --stream <id> required"); process.exit(1); }
  const root = git("rev-parse", "--show-toplevel");
  process.chdir(root);
  if (path.resolve(mainRepoRoot()) !== path.resolve(root)) {
    wtFail("worktree create must run from the main working tree, not a linked worktree");
  }
  try { loadConfig(); } catch (err) { wtFail(String(err.message || err)); }
  if (!SAFE_ID.test(streamIdArg)) wtFail(idError(streamIdArg));
  const streamFile = streamIdArg;
  const branch = `highway/${streamFile}`;
  const wtPath = `.lanes/worktrees/stream-${streamFile}`;
  clearEmptyShell(wtPath);
  if (fs.existsSync(wtPath)) {
    wtFail(`worktree already exists: ${wtPath} — run 'worktree remove --stream ${streamIdArg}' first`);
  }
  if (git("branch", "--list", branch).trim()) {
    wtFail(`branch already exists: ${branch} — integrate or delete it first`);
  }
  ensureExcluded(root);
  const base_sha = resolveBase(baseArg);
  git("worktree", "add", wtPath, "-b", branch, base_sha);
  syncIn(path.join(".lanes", "config.json"), path.join(wtPath, ".lanes", "config.json"));
  console.log(JSON.stringify({ ok: true, stream: streamIdArg, path: wtPath, branch, base_sha }));
}

function runWorktreeRemove(idArg, force, kind) {
  const flag = kind === "stream" ? "--stream" : "--task";
  if (!idArg) { console.error(`worktree remove: ${flag} <id> required`); process.exit(1); }
  if (!SAFE_ID.test(idArg)) wtFail(idError(idArg));
  const root = git("rev-parse", "--show-toplevel");
  process.chdir(root);
  const idFile = idArg;
  const wtPath = kind === "stream" ? `.lanes/worktrees/stream-${idFile}` : `.lanes/worktrees/${idFile}`;
  const branch = kind === "stream" ? `highway/${idFile}` : `lanes/${idFile}`;
  const idKey = kind === "stream" ? "stream" : "task";
  const shellCleared = clearEmptyShell(wtPath);
  if (!fs.existsSync(wtPath)) {
    // Directory manually deleted, or an empty shell just cleared? If git
    // still registers it, prune the stale registration and fall through
    // to branch cleanup; a task that never had a worktree (no shell, no
    // registration, no branch) is a refusal.
    const registered = isRegisteredWorktree(wtPath);
    const branchExists = git("branch", "--list", branch).trim() !== "";
    if (!registered && !branchExists && !shellCleared) wtFail(`no worktree at ${wtPath}`);
    if (registered) git("worktree", "prune");
    let branchRemoved = !branchExists;
    if (branchExists) {
      try { git("branch", "-d", branch); branchRemoved = true; } catch { branchRemoved = false; }
    }
    console.log(JSON.stringify({ ok: true, [idKey]: idArg, removed: wtPath, pruned: registered, shell_cleared: shellCleared, branch, branch_removed: branchRemoved }));
    return;
  }
  try {
    git("worktree", "remove", ...(force ? ["--force"] : []), wtPath);
  } catch (err) {
    wtFail(
      `git worktree remove refused (uncommitted changes? use --force to discard): ${String(err.stderr || err.message || err).trim()}`,
      { path: wtPath },
    );
  }
  // Windows leaves the empty top-level folder behind — finish the job, or
  // the next create for this id refuses on a shell.
  if (fs.existsSync(wtPath)) fs.rmSync(wtPath, { recursive: true, force: true });
  let branchRemoved = true;
  try { git("branch", "-d", branch); } catch { branchRemoved = false; } // unmerged — kept deliberately
  console.log(JSON.stringify({ ok: true, [idKey]: idArg, removed: wtPath, branch, branch_removed: branchRemoved }));
}

// ---------------------------------------------------------------- seed

// Session-start pointer (design spec 2026-07-26-rest-stop §5). The ONE
// deliberate fail-OPEN surface in this file: a SessionStart hook must
// never block or noise a session, so every failure mode — no repo, no
// seed, unreadable file — is silence and exit 0. This subcommand only
// reads and prints; failing open forfeits nothing the gate protects.
function runSeedCheck() {
  try {
    const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
    const p = path.join(root, ".lanes", "seed.md");
    if (fs.existsSync(p)) {
      const m = fs.readFileSync(p, "utf8").match(/^# Seed — (\d{4}-\d{2}-\d{2})/m);
      const date = m ? m[1] : new Date(fs.statSync(p).mtime).toISOString().slice(0, 10);
      console.log(`A rest-stop seed from ${date} exists — read .lanes/seed.md to resume.`);
    }
  } catch {
    // silence — see the fail-open note above
  }
  process.exit(0);
}

// ---------------------------------------------------------------- config knobs

// The five operational knobs /lanes-config exposes (design spec
// 2026-07-29-lanes-config §2-3). `config set` is the ONLY write path
// for them — validated with validateConfig before the write,
// fail-closed: any refusal leaves the file untouched.
const KNOBS = ["trust", "fix-rounds", "approval", "tiers", "failover"];

function configError(reason) {
  console.log(JSON.stringify({ ok: false, check: "config", reason }));
  process.exit(1);
}

function knobValues(cfg) {
  return {
    trust: cfg.automation.level,
    fix_rounds: cfg.automation.max_fix_rounds,
    approval: cfg.backend.approval_mode,
    tiers: cfg.backend.tiers,
    failover: cfg.backend.failover_tiers,
  };
}

function runConfigGet() {
  // Resolve the MAIN repo root — same rule gate/audit follow, so a run
  // from a project subdirectory still finds the config, and a run inside
  // a task worktree reads the MAIN repo's copy, never the worktree's own
  // checked-out snapshot (design spec 2026-07-29-lanes-config).
  // loadConfig throws on missing/invalid config — the top-level catch
  // reports it (existing refusal text, /lanes-init or migration pointer).
  console.log(JSON.stringify(knobValues(loadConfig(mainRepoRoot()))));
}

function runConfigSet(knob, value) {
  if (!KNOBS.includes(knob)) {
    configError(`unknown knob '${knob}' — knobs are: ${KNOBS.join(", ")}`);
  }
  if (value === undefined) configError(`usage: config set ${knob} <value>`);

  // Same root rule as config get — never the cwd, never a worktree's
  // own checked-out copy (design spec 2026-07-29-lanes-config).
  const root = mainRepoRoot();

  // Normalized view for the old value + the existing refusals on a
  // missing/invalid config (fail closed: a broken config cannot be
  // "fixed" through this path).
  const before = knobValues(loadConfig(root));
  const old = before[knob.replace("-", "_")];

  // Parse the value per knob (spec §3 step 2) — before any mutation.
  let parsed = value;
  if (knob === "fix-rounds") {
    if (!/^\d+$/.test(value)) configError(`'fix-rounds' must be an integer >= 1, got ${JSON.stringify(value)}`);
    parsed = Number(value);
  } else if (knob === "tiers" || knob === "failover") {
    parsed = knob === "failover" && value === "none"
      ? []
      : value.split(",").map((s) => s.trim());
    if (parsed.some((s) => s === "")) {
      configError(`'${knob}' must be a comma-separated list with no empty entries, got ${JSON.stringify(value)}`);
    }
  }

  // Mutate the RAW file, not the normalized view — loadConfig's
  // defaults must not leak into the file, except deliberately when
  // setting a knob creates the automation block (spec §3).
  const p = path.join(root, ".lanes", "config.json");
  const raw = JSON.parse(fs.readFileSync(p, "utf8"));
  if (knob === "trust" || knob === "fix-rounds") {
    const block = raw.automation ?? { level: "manual", max_fix_rounds: 2 };
    if (knob === "trust") block.level = parsed;
    else block.max_fix_rounds = parsed;
    raw.automation = block;
  } else if (knob === "approval") {
    raw.backend.approval_mode = parsed;
  } else if (knob === "tiers") {
    raw.backend.tiers = parsed;
  } else {
    raw.backend.failover_tiers = parsed;
  }

  const errors = validateConfig(raw);
  if (errors.length) configError(errors.join("; ")); // file untouched
  fs.writeFileSync(p, JSON.stringify(raw, null, 2) + "\n");
  console.log(JSON.stringify({ ok: true, knob, old, new: parsed }));
}

// ---------------------------------------------------------------- CLI

const [cmd, ...rest] = process.argv.slice(2);
function argOf(flag) {
  const i = rest.indexOf(flag);
  return i >= 0 ? rest[i + 1] : undefined;
}

function baseOf() {
  if (!rest.includes("--base")) return undefined;
  const v = argOf("--base");
  if (v === undefined) {
    console.log(JSON.stringify({ ok: false, check: "worktree", reason: "--base requires a ref value" }));
    process.exit(2);
  }
  return v;
}

try {
  if (cmd === "selftest") runSelftest();
  else if (cmd === "gate") runGate(argOf("--spec"));
  else if (cmd === "audit") runAudit(argOf("--task"));
  else if (cmd === "attention") runAttention(argOf("--spec"));
  else if (cmd === "doctor") runDoctor();
  else if (cmd === "seed" && rest[0] === "--check") runSeedCheck();
  else if (cmd === "config" && rest[0] === "get") runConfigGet();
  else if (cmd === "config" && rest[0] === "set") runConfigSet(rest[1], rest[2]);
  else if (cmd === "worktree" && rest[0] === "create" && rest.includes("--stream")) runWorktreeCreateStream(argOf("--stream"), baseOf());
  else if (cmd === "worktree" && rest[0] === "create") runWorktreeCreate(argOf("--spec"), baseOf());
  else if (cmd === "worktree" && rest[0] === "remove" && rest.includes("--stream")) runWorktreeRemove(argOf("--stream"), rest.includes("--force"), "stream");
  else if (cmd === "worktree" && rest[0] === "remove") runWorktreeRemove(argOf("--task"), rest.includes("--force"), "task");
  else {
    console.error("usage: lanes-validate.mjs <gate --spec <path> | audit --task <id> | doctor | attention --spec <path> | seed --check | config get | config set <knob> <value> | worktree create --spec <path> [--base <ref>] | worktree create --stream <id> [--base <ref>] | worktree remove --task <id> [--force] | worktree remove --stream <id> [--force] | selftest>");
    process.exit(1);
  }
} catch (err) {
  // fail closed: any unexpected error is a block, reported as JSON
  console.log(JSON.stringify({ ok: false, check: "error", reason: String((err && err.message) || err) }));
  process.exit(2);
}
