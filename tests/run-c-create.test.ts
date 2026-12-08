import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { DEFAULT_CONFIG, GITIGNORE_LINES, loadConfig, resolveRepo, runInit } from "../src/config";
import { HandoffsError } from "../src/errors";
import { createInstructions } from "../src/render/create";
import { renderBrief } from "../src/render/markdown";
import { CURSOR_COMMANDS } from "../src/cursor-commands";
import type { Handoff } from "../src/schema/handoff";
import { parseHandoffInput } from "../src/schema/rules";
import type { Config } from "../src/config";
import { PHASE2_CONFIG, implementHandoffInput } from "./helpers/phase2Setup";
import { call, createVia, openRig, type Body, type Rig } from "./helpers/runB";
import { testEnv } from "./helpers/env";
import { tmpRepo } from "./helpers/tmpRepo";
import reference from "./fixtures/handoffs/reference-brief.json";

const BRIEF_FIX = "link files with context.files and line ranges instead of pasting code; move logs to a file";
const SHORT_LINE = "Keep the brief short: link files with line ranges, don't paste code or logs.";

let rigs: Rig[] = [];
afterEach(async () => {
  for (const r of rigs) await r.close();
  rigs = [];
});
async function rig(config?: Config): Promise<Rig> {
  const r = await openRig(config === undefined ? {} : { config });
  rigs.push(r);
  return r;
}

type Warning = { path: string; problem: string; fix: string };
async function create(r: Rig, input: Body): Promise<{ id: string; warnings: Warning[]; status: string }> {
  const out = await call(r.planner, "handoff_create", input);
  expect(out.isError).toBe(false);
  return out.body as unknown as { id: string; warnings: Warning[]; status: string };
}

const input = (over: Body = {}): Body => ({ ...(implementHandoffInput() as unknown as Body), ...over });
const ctx = (over: Body): Body => ({ summary: "A short but long enough summary of the task at hand.", files: [{ path: "README.md", why: "Entry point." }], ...over });
const withoutMissing = (w: Warning[]): Warning[] => w.filter((x) => x.problem !== "file does not exist yet");

describe("AC53: context.files[].lines validation", () => {
  const parse = (lines: string) =>
    parseHandoffInput(input({ context: ctx({ files: [{ path: "README.md", why: "w", lines }] }) }), { config: PHASE2_CONFIG, repoRoot: "/nonexistent-root" });

  test.each(["120", "120-180", "7-7", "1", "10-2000"])("accepts %p", (lines) => {
    expect(parse(lines).ok).toBe(true);
  });

  test.each(["0", "180-120", "a-b", "120-", "-5", "01", "1-0", "1 - 2", " 5", "5 ", "1-2-3", "", "١٢"])("rejects %p", (lines) => {
    const r = parse(lines);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const issue = r.failure.issues.find((i) => i.path === "context.files[0].lines");
    expect(issue).toBeDefined();
    expect(issue?.fix).toBe('use "N" or "N-M" with 1 <= N <= M');
    expect(issue?.problem).toBe(`invalid line range '${lines}'`);
  });

  test("the path index follows the file's position", () => {
    const r = parseHandoffInput(
      input({ context: ctx({ files: [{ path: "README.md", why: "w" }, { path: "README.md", why: "w", lines: "9-1" }] }) }),
      { config: PHASE2_CONFIG, repoRoot: "/nonexistent-root" },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.failure.issues.map((i) => i.path)).toContain("context.files[1].lines");
  });

  test("through handoff_create: stored, and brief shows path:lines", async () => {
    const r = await rig();
    const id = await createVia(r.planner, input({ context: ctx({ files: [{ path: "README.md", why: "why-text", lines: "120-180" }] }) }));
    const g = await call(r.planner, "handoff_get", { id });
    expect(g.body.markdown as string).toContain("- `README.md:120-180`: why-text");
    const bad = await call(r.planner, "handoff_create", input({ context: ctx({ files: [{ path: "README.md", why: "w", lines: "0" }] }) }));
    expect(bad.body.error).toBe("validation_failed");
  });
});

describe("AC58: briefCharWarn config", () => {
  const cfgPath = (repoDir: string): string => path.join(repoDir, ".handproof", "config.json");

  test("absent → loads fine and no briefCharWarn key is invented", () => {
    const repo = tmpRepo();
    try {
      const paths = resolveRepo({ cwd: repo.dir, env: testEnv({ HANDPROOF_REPO: repo.dir }) });
      runInit(paths);
      expect(loadConfig(paths).briefCharWarn).toBeUndefined();
    } finally {
      repo.cleanup();
    }
  });

  test.each([0, -1, 1.5, "x", null, "8000"])("%p → config_invalid", (bad) => {
    const repo = tmpRepo();
    try {
      const paths = resolveRepo({ cwd: repo.dir, env: testEnv({ HANDPROOF_REPO: repo.dir }) });
      runInit(paths);
      fs.writeFileSync(cfgPath(repo.dir), JSON.stringify({ leaseMinutes: 30, checks: {}, briefCharWarn: bad }));
      let caught: unknown;
      try {
        loadConfig(paths);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(HandoffsError);
      expect((caught as HandoffsError).code).toBe("config_invalid");
    } finally {
      repo.cleanup();
    }
  });

  test("a positive integer is accepted and returned", () => {
    const repo = tmpRepo();
    try {
      const paths = resolveRepo({ cwd: repo.dir, env: testEnv({ HANDPROOF_REPO: repo.dir }) });
      runInit(paths);
      fs.writeFileSync(cfgPath(repo.dir), JSON.stringify({ leaseMinutes: 30, checks: {}, briefCharWarn: 1234 }));
      expect(loadConfig(paths).briefCharWarn).toBe(1234);
    } finally {
      repo.cleanup();
    }
  });

  test("DEFAULT_CONFIG and the file init writes are unchanged (no briefCharWarn)", () => {
    expect(DEFAULT_CONFIG.leaseMinutes).toBe(30);
    expect(Object.keys(DEFAULT_CONFIG)).not.toContain("briefCharWarn");
    const repo = tmpRepo();
    try {
      const paths = resolveRepo({ cwd: repo.dir, env: testEnv({ HANDPROOF_REPO: repo.dir }) });
      runInit(paths);
      expect(JSON.parse(fs.readFileSync(cfgPath(repo.dir), "utf8"))).toEqual(DEFAULT_CONFIG);
      expect(GITIGNORE_LINES.length).toBeGreaterThan(0);
    } finally {
      repo.cleanup();
    }
  });
});

describe("AC59: brief size warning", () => {
  test("10,000-char summary → created, field warning then (brief) warning", async () => {
    const r = await rig();
    const out = await create(r, input({ context: ctx({ summary: "s".repeat(10_000) }) }));
    expect(out.status).toBe("open");
    const w = withoutMissing(out.warnings);
    const paths = w.map((x) => x.path);
    expect(paths).toEqual(["context.summary", "(brief)"]);
    expect(w[0]).toEqual({
      path: "context.summary",
      problem: "10000 characters (warn above 1500)",
      fix: "move long text into a file and list it in context.files",
    });
    expect(w[1]?.problem).toMatch(/^brief is \d+ characters, about \d+ tokens at chars\/4 \(limit 8000 characters\)$/);
    expect(w[1]?.fix).toBe(BRIEF_FIX);
    const m = /^brief is (\d+) characters, about (\d+) tokens/.exec(w[1]?.problem ?? "");
    expect(Number(m?.[2])).toBe(Math.ceil(Number(m?.[1]) / 4));
  });

  test("reference-size handoff (the measure-script create) → no new warnings", async () => {
    const r = await rig();
    const h = reference.handoff;
    const out = await create(r, {
      kind: h.kind, title: h.title, goal: h.goal, to: h.to,
      context: { summary: h.context.summary, files: h.context.files.map((f) => ({ ...f, path: "README.md" })), decisions: h.context.decisions },
      scope: h.scope,
      acceptance: h.acceptance.map(({ id, description }) => ({ id, description })),
    });
    expect(out.warnings).toEqual([]);
  });

  test("exactly at the limit → no (brief) warning; one less → warning", async () => {
    const probe = await rig();
    const body = input({ context: ctx({ summary: "t".repeat(1400) }) });
    const first = await create(probe, body);
    const g = await call(probe.planner, "handoff_get", { id: first.id, detail: "full" });
    const chars = renderBrief(g.body.handoff as Handoff, []).length;
    expect(chars).toBeGreaterThan(1400);

    const at = await rig({ ...PHASE2_CONFIG, briefCharWarn: chars });
    expect((await create(at, body)).warnings.map((x) => x.path)).not.toContain("(brief)");

    const below = await rig({ ...PHASE2_CONFIG, briefCharWarn: chars - 1 });
    const out = await create(below, body);
    const warn = out.warnings.find((x) => x.path === "(brief)");
    expect(warn?.problem).toBe(`brief is ${chars} characters, about ${Math.ceil(chars / 4)} tokens at chars/4 (limit ${chars - 1} characters)`);
  });

  test("a configured limit replaces 8000: a small limit warns on a small brief", async () => {
    const r = await rig({ ...PHASE2_CONFIG, briefCharWarn: 100 });
    const out = await create(r, input());
    expect(out.warnings.map((x) => x.path)).toContain("(brief)");
    expect(out.status).toBe("open");
  });
});

describe("AC60: field and file-count warnings", () => {
  test("16 files → warning; 15 → none", async () => {
    const r = await rig();
    const f = (n: number): Body[] => Array.from({ length: n }, () => ({ path: "README.md", why: "Read first." }));
    const sixteen = await create(r, input({ context: ctx({ files: f(16) }) }));
    expect(withoutMissing(sixteen.warnings)).toContainEqual({
      path: "context.files",
      problem: "16 files listed (warn above 15)",
      fix: "list only the files the implementer must read first",
    });
    const fifteen = await create(r, input({ context: ctx({ files: f(15) }) }));
    expect(fifteen.warnings.map((x) => x.path)).not.toContain("context.files");
  });

  test("goal 1,501 chars → warning; 1,500 → none", async () => {
    const r = await rig();
    const over = await create(r, input({ goal: "g".repeat(1501) }));
    expect(over.warnings).toContainEqual({
      path: "goal",
      problem: "1501 characters (warn above 1500)",
      fix: "move long text into a file and list it in context.files",
    });
    const at = await create(r, input({ goal: "g".repeat(1500) }));
    expect(at.warnings.map((x) => x.path)).not.toContain("goal");
  });

  test("context.files[2].why over the limit → that path, and only that one", async () => {
    const r = await rig();
    const fs3 = [
      { path: "README.md", why: "ok" },
      { path: "README.md", why: "ok" },
      { path: "README.md", why: "w".repeat(1501) },
    ];
    const out = await create(r, input({ context: ctx({ files: fs3 }) }));
    const w = out.warnings.filter((x) => x.path.endsWith(".why"));
    expect(w).toEqual([
      { path: "context.files[2].why", problem: "1501 characters (warn above 1500)", fix: "move long text into a file and list it in context.files" },
    ]);
  });

  test("order: file-missing warnings, goal, summary, files[i].why, context.files, (brief)", async () => {
    const r = await rig();
    const many = Array.from({ length: 16 }, (_, i) => ({ path: i === 0 ? "no/such/file.ts" : "README.md", why: i === 1 ? "w".repeat(1600) : "ok" }));
    const out = await create(r, input({ goal: "g".repeat(1600), context: ctx({ summary: "s".repeat(8000), files: many }) }));
    const paths = out.warnings.map((x) => x.path);
    expect(paths).toEqual(["context.files[0].path", "goal", "context.summary", "context.files[1].why", "context.files", "(brief)"]);
  });

  test("warnings never block: a huge handoff still lands with status open", async () => {
    const r = await rig();
    const out = await create(r, input({ goal: "g".repeat(9000), context: ctx({ summary: "s".repeat(9000) }) }));
    expect(out.status).toBe("open");
    expect(out.warnings.length).toBeGreaterThanOrEqual(3);
  });
});

describe("AC61: create instructions carry the short-brief line", () => {
  test("createInstructions (with and without known checks)", () => {
    expect(createInstructions(["test"], "")).toContain(SHORT_LINE);
    expect(createInstructions(null, "a hint")).toContain(SHORT_LINE);
  });

  test("line sits in Field rules, after the context.tried bullet", () => {
    const t = createInstructions(null, "");
    const rules = t.slice(t.indexOf("## Field rules"), t.indexOf("## Kinds"));
    expect(rules).toContain(`- ${SHORT_LINE}`);
    expect(rules.indexOf("`context.tried`")).toBeLessThan(rules.indexOf(SHORT_LINE));
  });

  test("create prompt text", async () => {
    const r = await rig();
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const { createServer } = await import("../src/server");
    const server = createServer({ paths: r.paths, config: r.config, agent: { name: "planner", harness: "claude-code" }, service: r.plannerSvc.service });
    const client = new Client({ name: "prompt-probe", version: "0.0.1" });
    await server.connect(st);
    await client.connect(ct);
    try {
      const p = await client.getPrompt({ name: "create", arguments: {} });
      const text = p.messages.map((m) => (m.content as { text?: string }).text ?? "").join("\n");
      expect(text).toContain(SHORT_LINE);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("the Cursor handproof-create.md that init writes", () => {
    const repo = tmpRepo();
    try {
      const paths = resolveRepo({ cwd: repo.dir, env: testEnv({ HANDPROOF_REPO: repo.dir }) });
      runInit(paths);
      const written = fs.readFileSync(path.join(repo.dir, ".cursor", "commands", "handproof-create.md"), "utf8");
      expect(written).toContain(SHORT_LINE);
      expect(CURSOR_COMMANDS["handproof-create.md"]).toContain(SHORT_LINE);
    } finally {
      repo.cleanup();
    }
  });
});
