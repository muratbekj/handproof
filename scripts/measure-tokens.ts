#!/usr/bin/env bun
/**
 * Measures what handproof's MCP tools cost an agent: the size of the tool list per HANDPROOF_TOOLS
 * profile and of every response in a full handoff lifecycle (verbose and quiet checks).
 * Sizes are characters of JSON; tokens are the chars/4 estimate (Claude 5 counts about 2x that on JSON).
 *
 *   bun run measure:tokens [--json]
 *
 * It builds a throwaway git repo, so it also runs against older sources (for a before/after table).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { type RepoPaths, GITIGNORE_LINES, loadConfig, resolveRepo, runInit } from "../src/config.ts";
import type { AgentRef } from "../src/schema/handoff.ts";
import { createServer, type ServerDeps } from "../src/server.ts";
import { openService } from "../src/service/open.ts";
import { TOOL_PROFILES, type ToolProfile } from "../src/tools/profiles.ts";

const STEP_NAMES = [
  "create",
  "list",
  "claim",
  "update_1",
  "update_2",
  "submit_failed",
  "get_after_fail",
  "get_full_after_fail",
  "submit_passed",
  "verify",
  "get_after_pass",
  "get_full_after_pass",
  "review",
] as const;
type Step = (typeof STEP_NAMES)[number];

interface Row {
  step: Step;
  structuredChars: number;
  textChars: number;
  tokens: number;
}
type Lifecycle = "verbose" | "quiet";

const PLANNER: AgentRef = { name: "planner", harness: "other" };
const IMPLEMENTER: AgentRef = { name: "implementer", harness: "other" };

const tokensOf = (chars: number): number => Math.ceil(chars / 4);

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A check command: prints `chars` characters; with a flag path, fails the first time it runs. */
const CHECK_JS = `
const [chars, flag] = process.argv.slice(2);
const fs = require("node:fs");
process.stdout.write(("x".repeat(79) + "\\n").repeat(Math.ceil(Number(chars) / 80)).slice(0, Number(chars)));
if (flag && !fs.existsSync(flag)) { fs.writeFileSync(flag, "1"); process.exit(1); }
`;

function checkConfig(flagDir: string, lifecycle: Lifecycle): Record<string, unknown> {
  const bun = JSON.stringify(process.execPath).replaceAll('"', "'");
  const run = (chars: number, flag?: string): { run: string; timeoutSec: number } => ({
    run: `${bun} chk.js ${chars}${flag === undefined ? "" : ` '${join(flagDir, flag)}'`}`,
    timeoutSec: 60,
  });
  const verbose = lifecycle === "verbose";
  return {
    leaseMinutes: 30,
    checks: {
      alpha: run(verbose ? 3000 : 600, verbose ? undefined : "alpha"),
      beta: run(verbose ? 3000 : 0, verbose ? "beta" : undefined),
      gamma: run(verbose ? 3000 : 0),
    },
  };
}

interface Rig {
  dir: string;
  paths: RepoPaths;
  call(who: "planner" | "implementer", tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  commit(file: string): string;
  /** Tool list size per profile. */
  toolList(profile: ToolProfile): Promise<number>;
  close(): Promise<void>;
}

async function openRig(lifecycle: Lifecycle, record: (r: { structured: number; text: number }) => void): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), "handproof-measure-"));
  const flagDir = mkdtempSync(join(tmpdir(), "handproof-measure-flags-"));
  const clients: Client[] = [];
  const closers: (() => void)[] = [];
  const cleanup = async (): Promise<void> => {
    await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
    for (const c of closers) c();
    rmSync(dir, { recursive: true, force: true });
    rmSync(flagDir, { recursive: true, force: true });
  };
  try {
    return await buildRig(lifecycle, record, dir, flagDir, clients, closers, cleanup);
  } catch (err) {
    await cleanup();
    throw err;
  }
}

async function buildRig(
  lifecycle: Lifecycle,
  record: (r: { structured: number; text: number }) => void,
  dir: string,
  flagDir: string,
  clients: Client[],
  closers: (() => void)[],
  cleanup: () => Promise<void>,
): Promise<Rig> {
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "Measure"]);
  git(dir, ["config", "user.email", "measure@example.com"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  mkdirSync(join(dir, "src"), { recursive: true });
  for (const f of ["a", "b", "c", "d", "e"]) writeFileSync(join(dir, "src", `${f}.ts`), `export const ${f} = 1;\n`);
  writeFileSync(join(dir, "chk.js"), CHECK_JS);
  writeFileSync(join(dir, ".gitignore"), `# handproof\n${GITIGNORE_LINES.join("\n")}\n`);
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("HANDPROOF_")),
  );
  env.HANDPROOF_REPO = dir;
  const paths = resolveRepo({ cwd: dir, env });
  runInit(paths);
  writeFileSync(paths.configPath, `${JSON.stringify(checkConfig(flagDir, lifecycle), null, 2)}\n`);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "base"]);

  const config = loadConfig(paths);
  const build = async (agent: AgentRef, tools?: ToolProfile): Promise<Client> => {
    const handle = openService({ paths, config, agent });
    closers.push(() => {
      handle.close();
    });
    const deps: ServerDeps = { paths, config, agent, service: handle.service, tasks: handle.tasks, ...(tools === undefined ? {} : { tools }) };
    const server = createServer(deps);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: `measure-${agent.name}`, version: "0.0.1" });
    await client.connect(clientSide);
    clients.push(client);
    return client;
  };
  const planner = await build(PLANNER);
  const implementer = await build(IMPLEMENTER);

  let n = 0;
  return {
    dir,
    paths,
    async call(who, tool, args) {
      const res = await (who === "planner" ? planner : implementer).callTool({ name: tool, arguments: args });
      const structured = (res.structuredContent ?? {}) as Record<string, unknown>;
      const first = (res.content as { type: string; text?: string }[])[0];
      if (res.isError === true) throw new Error(`${tool} failed: ${first?.text ?? "(no text)"}`);
      record({ structured: JSON.stringify(structured).length, text: first?.text?.length ?? 0 });
      return structured;
    },
    commit(file) {
      n += 1;
      writeFileSync(join(dir, "src", file), `export const v${n} = ${n};\n`);
      git(dir, ["add", "-A"]);
      git(dir, ["commit", "-q", "-m", `work ${n}`]);
      return git(dir, ["rev-parse", "HEAD"]);
    },
    async toolList(profile) {
      const probe = await build(PLANNER, profile);
      return JSON.stringify((await probe.listTools()).tools).length;
    },
    close: cleanup,
  };
}

const FILES = ["a", "b", "c", "d", "e"].map((f) => ({
  path: `src/${f}.ts`,
  why: `Module ${f} holds part of the behaviour this handoff changes; read it before editing.`,
}));

const CREATE_ARGS = {
  kind: "implement",
  title: "Add token refresh to the auth middleware",
  goal: "Users can refresh an expired access token without signing in again, and every request keeps its session.",
  to: "implementer",
  context: {
    summary: "The auth middleware currently rejects expired tokens with a 401 response and the client signs in again.",
    files: FILES,
    decisions: [
      "Refresh tokens live in an httpOnly cookie, not in local storage.",
      "Access tokens stay valid for 15 minutes; do not change the lifetime.",
      "Reuse the existing session store; no new tables.",
    ],
  },
  scope: { allowed: ["src/**"], forbidden: ["src/secret/**"] },
  acceptance: [
    { id: "ac1", description: "An expired token can be refreshed and the request succeeds.", check: "alpha" },
    { id: "ac2", description: "A revoked refresh token is rejected with 401.", check: "beta" },
    { id: "ac3", description: "Types are consistent across the middleware.", check: "gamma" },
    { id: "ac4", description: "The refresh path is documented in a code comment." },
    { id: "ac5", description: "No unrelated files are changed." },
  ],
};

async function lifecycleRows(lifecycle: Lifecycle): Promise<Row[]> {
  let last = { structured: 0, text: 0 };
  const rig = await openRig(lifecycle, (r) => {
    last = r;
  });
  try {
    const rows: Row[] = [];
    const step = async (
      name: Step,
      who: "planner" | "implementer",
      tool: string,
      args: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const out = await rig.call(who, tool, args);
      rows.push({ step: name, structuredChars: last.structured, textChars: last.text, tokens: tokensOf(last.structured) });
      return out;
    };
    const created = await step("create", "planner", "handoff_create", CREATE_ARGS);
    const id = created.id as string;
    await step("list", "implementer", "handoff_list", {});
    await step("claim", "implementer", "handoff_claim", { id });
    await step("update_1", "implementer", "handoff_update", { id, note: "Read the middleware; starting on the refresh path." });
    await step("update_2", "implementer", "handoff_update", { id, note: "Refresh path written; running the checks next." });
    const criteria = ["ac1", "ac2", "ac3", "ac4", "ac5"].map((c) => ({ id: c, met: true, note: "Done and checked locally." }));
    const submit = {
      id,
      summary: "Added token refresh to the auth middleware: expired tokens are exchanged for a new pair using the refresh cookie.",
      criteria,
    };
    await step("submit_failed", "implementer", "handoff_submit", { ...submit, commits: [rig.commit("work-1.ts")] });
    await step("get_after_fail", "implementer", "handoff_get", { id });
    await step("get_full_after_fail", "implementer", "handoff_get", { id, detail: "full" });
    await step("submit_passed", "implementer", "handoff_submit", { ...submit, commits: [rig.commit("work-2.ts")] });
    await step("verify", "implementer", "handoff_verify", { id });
    await step("get_after_pass", "implementer", "handoff_get", { id });
    await step("get_full_after_pass", "implementer", "handoff_get", { id, detail: "full" });
    await step("review", "planner", "handoff_review", { id, decision: "accept" });
    if (rows.map((r) => r.step).join() !== STEP_NAMES.join()) throw new Error("lifecycle steps out of order");
    return rows;
  } finally {
    await rig.close();
  }
}

async function toolListSizes(): Promise<Record<string, { chars: number; tokens: number }>> {
  const rig = await openRig("quiet", () => undefined);
  try {
    const out: Record<string, { chars: number; tokens: number }> = {};
    for (const p of TOOL_PROFILES) {
      const chars = await rig.toolList(p);
      out[p] = { chars, tokens: tokensOf(chars) };
    }
    return out;
  } finally {
    await rig.close();
  }
}

function table(header: string[], rows: string[][]): string {
  const all = [header, ...rows];
  const widths = header.map((_, i) => Math.max(...all.map((r) => (r[i] ?? "").length)));
  return all.map((r) => r.map((c, i) => (i === 0 ? c.padEnd(widths[i] ?? 0) : c.padStart(widths[i] ?? 0))).join("  ")).join("\n");
}

async function main(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  if (argv.some((a) => a !== "--json")) {
    console.error("usage: bun run measure:tokens [--json]");
    return 2;
  }
  try {
    const toolList = await toolListSizes();
    const lifecycles = { verbose: await lifecycleRows("verbose"), quiet: await lifecycleRows("quiet") };
    const report = { estimate: "tokens = ceil(chars / 4)", toolList, lifecycles };
    if (json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return 0;
    }
    const out = ["Tool list per HANDPROOF_TOOLS profile (characters; tokens = chars/4, rounded up)"];
    out.push(table(["profile", "chars", "tokens"], TOOL_PROFILES.map((p) => [p, String(toolList[p]?.chars), String(toolList[p]?.tokens)])));
    for (const kind of ["verbose", "quiet"] as const) {
      out.push("", `Lifecycle, ${kind} checks (structured content characters; tokens = chars/4, rounded up)`);
      out.push(
        table(
          ["step", "structuredChars", "textChars", "tokens"],
          lifecycles[kind].map((r) => [r.step, String(r.structuredChars), String(r.textChars), String(r.tokens)]),
        ),
      );
    }
    out.push("", "Claude 5 counts about 2x chars/4 on JSON; use these numbers to compare runs, not as a bill.");
    process.stdout.write(`${out.join("\n")}\n`);
    return 0;
  } catch (err) {
    console.error(`measure-tokens: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
