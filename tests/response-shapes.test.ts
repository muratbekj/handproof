import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { main } from "../src/bin";
import { loadConfig, type Config, type RepoPaths } from "../src/config";
import { renderBrief } from "../src/render/markdown";
import { renderTask } from "../src/render/task";
import { workRules } from "../src/render/work";
import type { AgentRef } from "../src/schema/handoff";
import { createServer } from "../src/server";
import { openService } from "../src/service/open";
import { tailCutMarker } from "../src/verify/trim";
import type { Verification } from "../src/verify/verify";
import { captureStdoutStderr } from "./helpers/cliCapture";
import { testEnv } from "./helpers/env";
import { criteriaFor, implementHandoffInput, initPhase2Repo } from "./helpers/phase2Setup";
import { AGENTS } from "./helpers/serviceSetup";
import { VALID_PAYLOADS } from "./helpers/taskFixtures";
import { tmpRepo, type TmpRepo } from "./helpers/tmpRepo";

const PROJECT_ROOT = path.join(import.meta.dir, "..");
const README = fs.readFileSync(path.join(PROJECT_ROOT, "README.md"), "utf8");
const SUMMARY = "Implemented the auth ok marker under src/auth and stayed inside the allowed scope.";

/**
 * Three checks that each print ~3 KB; `c3` also fails until src/auth/ok.txt exists.
 * Checks run as plain argv with no shell (pipes and `;` do not work), so each one is a `bun -e` script.
 * Inside the double quotes a backslash before `n` is kept, so JavaScript sees the `\\n` escape.
 */
const CONFIG: Config = {
  leaseMinutes: 30,
  checks: {
    c1: { run: "bun -e \"process.stdout.write('X'.repeat(3000) + '\\nEND_C1\\n')\"", timeoutSec: 60 },
    c2: { run: "bun -e \"process.stdout.write('Y'.repeat(3000) + '\\nEND_C2\\n')\"", timeoutSec: 60 },
    c3: {
      run: "bun -e \"process.stdout.write('Z'.repeat(3000) + '\\nEND_C3\\n'); process.exit(require('fs').existsSync('src/auth/ok.txt') ? 0 : 1)\"",
      timeoutSec: 60,
    },
    big: { run: "bun -e \"process.stdout.write('Q'.repeat(6000))\"", timeoutSec: 60 },
  },
};

const THREE = [
  { id: "ac1", description: "First check passes.", check: "c1" },
  { id: "ac2", description: "Second check passes.", check: "c2" },
  { id: "ac3", description: "Third check passes once the file exists.", check: "c3" },
];

interface Ctx {
  repo: TmpRepo;
  paths: RepoPaths;
  config: Config;
  planner: Client;
  worker: Client;
  plannerSvc: OpenedService;
  workerSvc: OpenedService;
}

type OpenedService = ReturnType<typeof openService>;
let cleanups: (() => Promise<void>)[] = [];
let repoToClean: TmpRepo | null = null;

beforeEach(() => {
  cleanups = [];
});
afterEach(async () => {
  for (const c of cleanups.reverse()) await c();
  repoToClean?.cleanup();
  repoToClean = null;
});

async function connect(paths: RepoPaths, config: Config, agent: AgentRef) {
  const svc = openService({ paths, config, agent });
  const server = createServer({ paths, config, agent, service: svc.service, tasks: svc.tasks });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: `shape-${agent.name}`, version: "0.0.1" });
  await server.connect(st);
  await client.connect(ct);
  cleanups.push(async () => {
    await client.close();
    await server.close();
    svc.close();
  });
  return { client, svc };
}

async function setup(config: Config = CONFIG): Promise<Ctx> {
  const repo = tmpRepo();
  repoToClean = repo;
  const paths = initPhase2Repo(repo, config);
  const loaded = loadConfig(paths);
  const p = await connect(paths, loaded, AGENTS.planner);
  const w = await connect(paths, loaded, AGENTS.cursorImpl);
  return { repo, paths, config: loaded, planner: p.client, worker: w.client, plannerSvc: p.svc, workerSvc: w.svc };
}

type Body = Record<string, unknown>;
async function call(c: Client, name: string, args: Body = {}): Promise<{ isError: boolean; body: Body }> {
  const r = await c.callTool({ name, arguments: args });
  return { isError: r.isError === true, body: r.structuredContent as Body };
}

/** handoff_create returns `handoff.id` in 0.2.0 and `id` from 0.3.0 on (run B); accept both. */
function createdId(body: Body): string {
  const nested = (body.handoff as { id?: string } | undefined)?.id;
  return nested ?? (body.id as string);
}

async function createAndClaim(ctx: Ctx, acceptance = THREE): Promise<string> {
  const created = await call(ctx.planner, "handoff_create", implementHandoffInput(acceptance));
  expect(created.isError).toBe(false);
  const id = createdId(created.body);
  const claimed = await call(ctx.worker, "handoff_claim", { id });
  expect(claimed.isError).toBe(false);
  return id;
}

const submitArgs = (id: string, extra: Body = {}): Body => ({
  id,
  summary: SUMMARY,
  criteria: criteriaFor(["ac1", "ac2", "ac3"]),
  ...extra,
});

type Check = Verification["checks"][number];
const byName = (v: Verification, n: string): Check => {
  const c = v.checks.find((x) => x.name === n);
  if (c === undefined) throw new Error(`no check ${n}`);
  return c;
};
const MARK = tailCutMarker(1500);

function expectTrimmed(v: Verification): void {
  expect(byName(v, "c1").passed).toBe(true);
  expect(byName(v, "c1").outputTail).toBe("");
  expect(byName(v, "c2").outputTail).toBe("");
  const bad = byName(v, "c3");
  expect(bad.passed).toBe(false);
  expect(bad.outputTail.startsWith(MARK)).toBe(true);
  expect(bad.outputTail.length).toBeLessThanOrEqual(MARK.length + 1500);
  expect(bad.outputTail.trimEnd().endsWith("END_C3")).toBe(true);
  expect(bad.logPath).not.toBeNull();
}

function expectUntrimmed(v: Verification): void {
  expect(byName(v, "c1").outputTail).toContain("END_C1");
  expect(byName(v, "c2").outputTail).toContain("END_C2");
  const bad = byName(v, "c3");
  expect(bad.outputTail.startsWith(MARK)).toBe(false);
  expect(bad.outputTail.length).toBeGreaterThan(1500 + MARK.length);
}

describe("handoff_submit / handoff_verify trimming (AC20-AC23, AC25)", () => {
  test("AC20/AC25/AC22: default submit trims tails, detail:full does not, stored events are trimmed", async () => {
    const ctx = await setup();
    const id = await createAndClaim(ctx);

    const def = await call(ctx.worker, "handoff_submit", submitArgs(id));
    expect(def.isError).toBe(false);
    expect(Object.keys(def.body).sort()).toEqual(["handoff", "verification"]);
    expect((def.body.handoff as { status: string }).status).toBe("changes_requested");
    const vDef = def.body.verification as Verification;
    expectTrimmed(vDef);

    const full = await call(ctx.worker, "handoff_submit", submitArgs(id, { detail: "full" }));
    expect(full.isError).toBe(false);
    const vFull = full.body.verification as Verification;
    expectUntrimmed(vFull);

    // AC25: trim changes only tails.
    expect(vFull.passed).toBe(vDef.passed);
    expect(vFull.criteria).toEqual(vDef.criteria);
    expect(vFull.scope).toEqual(vDef.scope);
    expect(vFull.checks.map((c) => [c.name, c.passed, c.exitCode, c.timedOut])).toEqual(
      vDef.checks.map((c) => [c.name, c.passed, c.exitCode, c.timedOut]),
    );

    // AC22: both stored changes_requested events hold the trimmed form, whatever detail was used.
    const got = await call(ctx.planner, "handoff_get", { id, detail: "full" });
    const events = got.body.events as { type: string; data: { verification?: Verification } }[];
    const stored = events.filter((e) => e.type === "changes_requested");
    expect(stored).toHaveLength(2);
    for (const e of stored) {
      const v = e.data.verification;
      if (v === undefined) throw new Error("event without verification");
      expectTrimmed(v);
    }
  });

  test("AC22: a passing submit stores a trimmed `verified` event even with detail:full", async () => {
    const ctx = await setup();
    const id = await createAndClaim(ctx);
    fs.mkdirSync(path.join(ctx.repo.dir, "src", "auth"), { recursive: true });
    fs.writeFileSync(path.join(ctx.repo.dir, "src", "auth", "ok.txt"), "ok\n");
    const r = await call(ctx.worker, "handoff_submit", submitArgs(id, { detail: "full" }));
    expect((r.body.handoff as { status: string }).status).toBe("verified");
    const vFull = r.body.verification as Verification;
    expect(byName(vFull, "c1").outputTail).toContain("END_C1"); // passed tails are present in full
    const got = await call(ctx.planner, "handoff_get", { id, detail: "full" });
    const events = got.body.events as { type: string; data: { verification?: Verification } }[];
    const verified = events.find((e) => e.type === "verified");
    const v = verified?.data.verification;
    if (v === undefined) throw new Error("no verified event");
    for (const c of v.checks) expect(c.outputTail).toBe("");
  });

  test("AC21/AC22: handoff_verify default and detail:full, and the stored verification event", async () => {
    const ctx = await setup();
    const id = await createAndClaim(ctx);
    await call(ctx.worker, "handoff_submit", submitArgs(id));

    const def = await call(ctx.planner, "handoff_verify", { id });
    expect(def.isError).toBe(false);
    expect(Object.keys(def.body)).toEqual(["verification"]);
    expectTrimmed(def.body.verification as Verification);

    const full = await call(ctx.planner, "handoff_verify", { id, detail: "full" });
    expect(Object.keys(full.body)).toEqual(["verification"]);
    expectUntrimmed(full.body.verification as Verification);

    const got = await call(ctx.planner, "handoff_get", { id, detail: "full" });
    const events = got.body.events as { type: string; data: { verification?: Verification } }[];
    const stored = events.filter((e) => e.type === "verification");
    expect(stored).toHaveLength(2);
    for (const e of stored) {
      const v = e.data.verification;
      if (v === undefined) throw new Error("event without verification");
      expectTrimmed(v);
    }
  });

  test("AC23: the log file keeps all 6000 chars after a default submit", async () => {
    const ctx = await setup();
    const id = await createAndClaim(ctx, [{ id: "ac1", description: "Big output check.", check: "big" }]);
    const r = await call(ctx.worker, "handoff_submit", {
      id,
      summary: SUMMARY,
      criteria: criteriaFor(["ac1"]),
    });
    expect(r.isError).toBe(false);
    const v = r.body.verification as Verification;
    const big = byName(v, "big");
    expect(big.passed).toBe(true);
    expect(big.outputTail).toBe(""); // passed → trimmed away
    expect(big.logPath).not.toBeNull();
    const logPath = big.logPath ?? "";
    expect(logPath.startsWith(".handproof/runs/")).toBe(true);
    const log = fs.readFileSync(path.join(ctx.repo.dir, logPath), "utf8");
    expect(log.split("").filter((ch) => ch === "Q").length).toBe(6000);
  });
});

describe("old rows with untrimmed verification events (AC24)", () => {
  test("renderBrief, get brief/full and handproof stats all work; full returns the long tail", async () => {
    const ctx = await setup();
    const created = await call(ctx.planner, "handoff_create", implementHandoffInput(THREE));
    const id = createdId(created.body);
    const long = "L".repeat(4096);
    const old: Verification = {
      at: "2026-11-05T10:00:00.000Z",
      by: "cursor-impl",
      passed: true,
      checks: [
        {
          name: "c1",
          passed: true,
          exitCode: 0,
          signal: null,
          timedOut: false,
          truncated: false,
          durationMs: 5,
          logPath: `.handproof/runs/${id}/old.log`,
          outputTail: long,
        },
      ],
      scope: { base: null, usedMergeBase: false, files: [], ignored: [], violations: [] },
      criteria: [],
    };
    ctx.plannerSvc.repo.appendEvent(id, {
      at: "2026-11-05T10:00:00.000Z",
      actor: "cursor-impl",
      type: "verification",
      data: { verification: old },
    });

    const full = await call(ctx.planner, "handoff_get", { id, detail: "full" });
    const events = full.body.events as { type: string; data: { verification?: Verification } }[];
    const row = events.find((e) => e.type === "verification");
    expect(row?.data.verification?.checks[0]?.outputTail).toBe(long);
    const handoff = full.body.handoff as Parameters<typeof renderBrief>[0];
    const brief = renderBrief(handoff, full.body.events as Parameters<typeof renderBrief>[1]);
    expect(full.body.markdown).toBe(brief);

    const def = await call(ctx.planner, "handoff_get", { id });
    expect(def.isError).toBe(false);
    expect(def.body.markdown).toBe(brief);

    const env = testEnv({ HANDPROOF_REPO: ctx.repo.dir, HANDPROOF_AGENT: "human-cli" });
    const stats = await captureStdoutStderr(() => main(["stats", "--json"], env, ctx.repo.dir));
    expect(stats.code).toBe(0);
    const report = JSON.parse(stats.out) as { handoffs: { id: string; payloads: { verify: unknown } }[] };
    expect(report.handoffs.find((h) => h.id === id)?.payloads.verify).not.toBeNull();
  });
});

describe("handoff_get shapes (AC14, AC15, AC17)", () => {
  test("AC14/AC15: brief is { id, status, markdown }; full is { handoff, events, markdown }", async () => {
    const ctx = await setup();
    const id = await createAndClaim(ctx);
    await call(ctx.worker, "handoff_submit", submitArgs(id));
    await call(ctx.worker, "handoff_submit", submitArgs(id)); // two verification rounds

    const full = await call(ctx.planner, "handoff_get", { id, detail: "full" });
    expect(Object.keys(full.body).sort()).toEqual(["events", "handoff", "markdown"]);
    const events = full.body.events as { type: string }[];
    expect(events.filter((e) => e.type === "changes_requested").length).toBeGreaterThanOrEqual(2);
    const handoff = full.body.handoff as Parameters<typeof renderBrief>[0];
    const expected = renderBrief(handoff, full.body.events as Parameters<typeof renderBrief>[1]);
    expect(full.body.markdown).toBe(expected);
    expect(handoff.id).toBe(id);
    expect(handoff.status).toBe("changes_requested");

    const brief = await call(ctx.planner, "handoff_get", { id });
    expect(Object.keys(brief.body).sort()).toEqual(["id", "markdown", "status"]);
    expect(brief.body.id).toBe(id);
    expect(brief.body.status).toBe("changes_requested");
    expect(brief.body.markdown).toBe(expected);

    const explicit = await call(ctx.planner, "handoff_get", { id, detail: "brief" });
    expect(explicit.body).toEqual(brief.body);
  });

  test("AC17: detail:'verbose' → validation_failed with path detail and the fix text", async () => {
    const ctx = await setup();
    const id = await createAndClaim(ctx);
    const cases: [string, string, Body][] = [
      ["handoff_get", "use one of: brief, full", { id }],
      ["task_get", "use one of: brief, full", { id: "t_nope" }],
      ["handoff_submit", "use one of: summary, full", submitArgs(id)],
      ["handoff_verify", "use one of: summary, full", { id }],
    ];
    for (const [tool, fix, args] of cases) {
      const caller = tool === "handoff_submit" ? ctx.worker : ctx.planner;
      const r = await call(caller, tool, { ...args, detail: "verbose" });
      expect(r.isError).toBe(true);
      expect(r.body.error).toBe("validation_failed");
      const issues = r.body.issues as { path: string; fix: string }[];
      const issue = issues.find((i) => i.path === "detail");
      expect(issue?.fix).toBe(fix);
    }
  });
});

describe("task_get shapes (AC16)", () => {
  test("brief is { id, status, markdown } and full is { task, events, handoffs, markdown }", async () => {
    const ctx = await setup();
    fs.mkdirSync(path.join(ctx.repo.dir, "notes"), { recursive: true });
    fs.writeFileSync(path.join(ctx.repo.dir, "notes/RESEARCH.md"), "# r\n");
    fs.writeFileSync(path.join(ctx.repo.dir, "notes/PLAN.md"), "# p\n");
    const created = await call(ctx.planner, "task_create", { goal: "Add rate limiting to POST /login" });
    const id = (created.body.task as { id: string }).id;
    await call(ctx.planner, "task_transition", { id, to: "researching", payload: VALID_PAYLOADS["new>researching"] });
    const second = await call(ctx.planner, "task_transition", {
      id,
      to: "planning",
      payload: VALID_PAYLOADS["researching>planning"],
    });
    expect(second.isError).toBe(false);

    const full = await call(ctx.planner, "task_get", { id, detail: "full" });
    expect(Object.keys(full.body).sort()).toEqual(["events", "handoffs", "markdown", "task"]);
    expect((full.body.events as unknown[]).length).toBeGreaterThanOrEqual(3);
    const expected = renderTask(
      full.body.task as Parameters<typeof renderTask>[0],
      full.body.events as Parameters<typeof renderTask>[1],
      full.body.handoffs as Parameters<typeof renderTask>[2],
    );
    expect(full.body.markdown).toBe(expected);

    const brief = await call(ctx.planner, "task_get", { id });
    expect(Object.keys(brief.body).sort()).toEqual(["id", "markdown", "status"]);
    expect(brief.body.id).toBe(id);
    expect(brief.body.status).toBe("planning");
    expect(brief.body.markdown).toBe(expected);
  });
});

describe("handoff_claim shape (AC26, AC27)", () => {
  test("AC26: { id, status, leaseUntil, markdown } with the 0.2.0 markdown formula byte for byte", async () => {
    const ctx = await setup();
    const created = await call(ctx.planner, "handoff_create", implementHandoffInput(THREE));
    const id = createdId(created.body);
    const r = await call(ctx.worker, "handoff_claim", { id });
    expect(r.isError).toBe(false);
    expect(Object.keys(r.body).sort()).toEqual(["id", "leaseUntil", "markdown", "status"]);
    const h = ctx.workerSvc.repo.get(id);
    if (h === null) throw new Error("missing handoff");
    const events = ctx.workerSvc.repo.events(id);
    expect(r.body.id).toBe(id);
    expect(r.body.status).toBe("claimed");
    expect(r.body.leaseUntil).toBe(h.claim?.leaseUntil ?? "");
    expect(r.body.markdown).toBe(`${renderBrief(h, events)}\n\n${workRules(h, ctx.config.leaseMinutes)}`);
  });

  test("AC27: already_claimed, not_addressed_to_you and nothing_to_claim keep their shapes", async () => {
    const ctx = await setup();
    const created = await call(ctx.planner, "handoff_create", implementHandoffInput(THREE));
    const id = createdId(created.body);
    const first = await call(ctx.worker, "handoff_claim", { id });
    const again = await call(ctx.planner, "handoff_claim", { id });
    expect(again.isError).toBe(true);
    expect(again.body.error).toBe("already_claimed");
    expect(again.body.by).toBeDefined();
    expect(again.body.leaseUntil).toBe(first.body.leaseUntil as string);
    expect(typeof again.body.message).toBe("string");

    const other = await call(ctx.planner, "handoff_create", {
      ...implementHandoffInput(THREE),
      title: "Handoff for somebody else entirely",
      to: "someone-else",
    });
    const otherId = createdId(other.body);
    const wrong = await call(ctx.worker, "handoff_claim", { id: otherId });
    expect(wrong.isError).toBe(true);
    expect(wrong.body.error).toBe("not_addressed_to_you");

    const none = await call(ctx.worker, "handoff_claim", {});
    expect(none.isError).toBe(true);
    expect(none.body.error).toBe("nothing_to_claim");
    expect(none.body.message).toBe("no open handoffs addressed to cursor-impl or any");
  });
});

describe("version, README and descriptions (AC18, AC28)", () => {
  test("AC18: package.json is 0.3.0 and --version prints it", async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8")) as { version: string };
    expect(pkg.version).toBe("0.3.0");
    const r = await captureStdoutStderr(() => main(["--version"], testEnv(), process.cwd()));
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe("0.3.0");
  });

  test("AC18: README has an 'Upgrading from 0.2' section listing every changed default", () => {
    const lines = README.split("\n");
    const start = lines.findIndex((l) => /^#{1,6}\s+Upgrading from 0\.2/.test(l));
    expect(start).toBeGreaterThanOrEqual(0);
    const level = (/^(#+)/.exec(lines[start] ?? "")?.[1] ?? "#").length;
    const body: string[] = [];
    for (const l of lines.slice(start + 1)) {
      const m = /^(#+)\s/.exec(l);
      if (m !== null && (m[1]?.length ?? 99) <= level) break;
      body.push(l);
    }
    const text = body.join("\n");
    // Steps 5-7 (this run) must be listed; list and acks are added in step 8 (run B).
    for (const needle of ["handoff_get", "task_get", "handoff_submit", "handoff_verify", "handoff_claim", "detail"]) {
      expect(text).toContain(needle);
    }
  });

  test("AC28: tool descriptions of get, task_get, submit, verify mention detail and the new default", async () => {
    const ctx = await setup();
    const tools = (await ctx.planner.listTools()).tools;
    const desc = (n: string): string => tools.find((t) => t.name === n)?.description ?? "";
    for (const n of ["handoff_get", "task_get"]) {
      expect(desc(n)).toContain("detail");
      expect(desc(n)).toContain("full");
    }
    // Run C (§10.4.7): submit/verify descriptions no longer repeat `detail`; the property says it.
    for (const n of ["handoff_submit", "handoff_verify"]) {
      expect(desc(n)).not.toContain("detail");
    }
    expect(desc("handoff_claim")).toContain("markdown");
    const schema = (n: string) =>
      (tools.find((t) => t.name === n)?.inputSchema as { properties?: Record<string, { description?: string }> })
        .properties?.detail?.description;
    // 0.3.0 run B tier 2 (§9.3.6): the get/task_get detail text is shorter.
    expect(schema("handoff_get")).toBe('"brief" (default) or "full"');
    expect(schema("task_get")).toBe('"brief" (default) or "full"');
    const sv = '"summary" (default: passed checks without output, failed checks with the last 1500 characters) or "full"';
    expect(schema("handoff_submit")).toBe(sv);
    expect(schema("handoff_verify")).toBe(sv);
  });

  test("AC28: README tool rows for the five tools describe the new default and detail", () => {
    const rows = README.split("\n").filter((l) => l.startsWith("|"));
    // The row whose FIRST cell is the tool (other rows may merely mention it).
    const row = (tool: string): string => rows.find((l) => l.startsWith(`| \`${tool}\` |`)) ?? "";
    for (const tool of ["handoff_get", "task_get", "handoff_submit", "handoff_verify"]) {
      expect(row(tool)).toContain("detail");
    }
    expect(row("handoff_claim")).toContain("markdown");
    expect(row("handoff_claim")).not.toContain("handoff,");
  });
});
