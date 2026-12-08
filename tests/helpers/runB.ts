import * as fs from "node:fs";
import * as path from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig, type Config, type RepoPaths } from "../../src/config";
import type { AgentRef } from "../../src/schema/handoff";
import { createServer, type ServerDeps } from "../../src/server";
import { openService } from "../../src/service/open";
import type { ToolProfile } from "../../src/tools/profiles";
import { criteriaFor, implementHandoffInput, initPhase2Repo } from "./phase2Setup";
import { AGENTS } from "./serviceSetup";
import { tmpRepo, type TmpRepo } from "./tmpRepo";

export type Body = Record<string, unknown>;
type Opened = ReturnType<typeof openService>;

export interface RigOptions {
  /** `tools` profile passed to createServer. */
  tools?: ToolProfile;
  /** Pass the task service (default true). */
  tasks?: boolean;
  /** Advance the clock one second per call so creation order is deterministic (default true). */
  clock?: boolean;
  config?: Config;
}

export interface Rig {
  repo: TmpRepo;
  paths: RepoPaths;
  config: Config;
  planner: Client;
  worker: Client;
  plannerSvc: Opened;
  workerSvc: Opened;
  close(): Promise<void>;
}

/** Result of one tool call as the tests read it: raw result, parsed body, text block(s). */
export interface Called {
  isError: boolean;
  body: Body;
  texts: string[];
  raw: { content: unknown[]; structuredContent?: unknown; isError?: boolean };
}

export async function call(c: Client, name: string, args: Body = {}): Promise<Called> {
  const raw = await c.callTool({ name, arguments: args });
  const texts = raw.content
    .filter((b): b is { type: "text"; text: string } => (b as { type?: string }).type === "text")
    .map((b) => b.text);
  return { isError: raw.isError === true, body: raw.structuredContent as Body, texts, raw };
}

/** Server-side toolset for one agent, wired over an in-memory transport. */
async function connect(
  paths: RepoPaths,
  config: Config,
  agent: AgentRef,
  opts: RigOptions,
  now: () => Date,
  cleanup: (() => Promise<void>)[],
): Promise<{ client: Client; svc: Opened }> {
  const svc = openService({ paths, config, agent, now });
  const deps: ServerDeps = { paths, config, agent, service: svc.service };
  if (opts.tasks !== false) deps.tasks = svc.tasks;
  if (opts.tools !== undefined) deps.tools = opts.tools;
  const server = createServer(deps);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: `rig-${agent.name}`, version: "0.0.1" });
  await server.connect(st);
  await client.connect(ct);
  cleanup.push(async () => {
    await client.close();
    await server.close();
    svc.close();
  });
  return { client, svc };
}

/** A temp repo with checks configured, notes files for task moves, and a planner and a worker client. */
export async function openRig(opts: RigOptions = {}): Promise<Rig> {
  const repo = tmpRepo();
  const paths = initPhase2Repo(repo, opts.config);
  fs.mkdirSync(path.join(repo.dir, "notes"), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, "notes/RESEARCH.md"), "# r\n");
  fs.writeFileSync(path.join(repo.dir, "notes/PLAN.md"), "# p\n");
  // Commit them so no change pre-exists when a handoff is created (the ack has no `note`).
  repo.git(["add", "notes", ".cursor"]);
  repo.git(["commit", "-m", "notes for task moves"]);
  const config = loadConfig(paths);
  let tick = 0;
  const base = Date.now();
  const now = opts.clock === false ? () => new Date() : () => new Date(base + tick++ * 1000);
  const cleanup: (() => Promise<void>)[] = [];
  const p = await connect(paths, config, AGENTS.planner, opts, now, cleanup);
  const w = await connect(paths, config, AGENTS.cursorImpl, opts, now, cleanup);
  return {
    repo,
    paths,
    config,
    planner: p.client,
    worker: w.client,
    plannerSvc: p.svc,
    workerSvc: w.svc,
    async close() {
      for (const fn of cleanup.reverse()) await fn();
      repo.cleanup();
    },
  };
}

/** Valid create input with a unique title (`Handoff number NN for list size` is 31 chars for NN < 100). */
export function titledInput(n: number, extra: Body = {}): Body {
  const nn = String(n).padStart(2, "0");
  return { ...implementHandoffInput(), title: `Handoff number ${nn} for list size`, ...extra };
}

/** Creates a handoff through the tool and returns its id (reads `id`, the 0.3.0 ack key). */
export async function createVia(c: Client, input: Body): Promise<string> {
  const r = await call(c, "handoff_create", input);
  if (r.isError) throw new Error(`handoff_create failed: ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}

/** Claims `id` as the worker, writes the in-scope file and submits; returns the submit call. */
export async function claimAndSubmit(rig: Rig, id: string): Promise<Called> {
  const claimed = await call(rig.worker, "handoff_claim", { id });
  if (claimed.isError) throw new Error(`claim failed: ${JSON.stringify(claimed.body)}`);
  fs.mkdirSync(path.join(rig.repo.dir, "src", "auth"), { recursive: true });
  fs.writeFileSync(path.join(rig.repo.dir, "src", "auth", "ok.txt"), "ok\n");
  return call(rig.worker, "handoff_submit", {
    id,
    summary: "Added the auth ok marker under src/auth, inside the allowed scope.",
    criteria: criteriaFor(["ac1"]),
  });
}

