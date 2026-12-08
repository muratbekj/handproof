import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { main } from "../../src/bin";
import { loadConfig, type RepoPaths } from "../../src/config";
import { openService } from "../../src/service/open";
import { AGENTS } from "./serviceSetup";
import { DEMO_CONFIG, criteriaFor, implementHandoffInput, initPhase2Repo } from "./phase2Setup";
import { captureStdoutStderr } from "./cliCapture";
import { testEnv } from "./env";
import type { TmpRepo } from "./tmpRepo";

export const SUBMIT_SUMMARY =
  "Implemented auth ok marker file under src/auth and kept edits inside the allowed scope.";

export function demoInput(title = "Token stats test handoff") {
  return {
    ...implementHandoffInput([
      { id: "ac1", description: "Auth ok file exists and scope is respected.", check: "test" },
    ]),
    title,
  };
}

/**
 * Handoff A: claimed, first submit fails (check `test -f src/auth/ok.txt`, file missing),
 * second submit passes, so it ends `verified` with 2 verification rounds.
 * Handoff B: open. Services are closed on return.
 */
export async function buildAandB(repo: TmpRepo): Promise<{ paths: RepoPaths; a: string; b: string }> {
  const paths = initPhase2Repo(repo, DEMO_CONFIG);
  const config = loadConfig(paths);
  const planner = openService({ paths, config, agent: AGENTS.planner });
  const createdA = planner.service.create(demoInput("Handoff A for stats tests"));
  const createdB = planner.service.create(demoInput("Handoff B for stats tests"));
  if (!createdA.ok || !createdB.ok) throw new Error("create failed");
  const a = createdA.value.handoff.id;
  const b = createdB.value.handoff.id;
  planner.close();

  const worker = openService({ paths, config, agent: AGENTS.cursorImpl });
  const claimed = worker.service.claim(a);
  if (!claimed.ok) throw new Error(`claim failed: ${JSON.stringify(claimed.error)}`);
  const first = await worker.service.submit(a, { summary: SUBMIT_SUMMARY, criteria: criteriaFor(["ac1"]) });
  if (!first.ok) throw new Error(`first submit failed: ${JSON.stringify(first.error)}`);
  fs.mkdirSync(path.join(repo.dir, "src", "auth"), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, "src", "auth", "ok.txt"), "ok\n");
  const second = await worker.service.submit(a, { summary: SUBMIT_SUMMARY, criteria: criteriaFor(["ac1"]) });
  if (!second.ok) throw new Error(`second submit failed: ${JSON.stringify(second.error)}`);
  worker.close();
  return { paths, a, b };
}

export async function runCli(
  repo: TmpRepo,
  args: string[],
): Promise<{ code: number; out: string; err: string }> {
  const env = testEnv({ HANDPROOF_REPO: repo.dir, HANDPROOF_AGENT: "human-cli" });
  return captureStdoutStderr(() => main(args, env, repo.dir));
}

export interface PayloadSize {
  chars: number;
  tokens: number;
}
export interface StatsJson {
  estimate: string;
  handoffs: {
    id: string;
    status: string;
    rounds: number;
    payloads: { get: PayloadSize; get_full: PayloadSize; claim: PayloadSize; verify: PayloadSize | null };
  }[];
  total: { get: PayloadSize; get_full: PayloadSize; claim: PayloadSize; verify: PayloadSize };
}

export async function statsJson(repo: TmpRepo, extra: string[] = []): Promise<StatsJson> {
  const r = await runCli(repo, ["stats", "--json", ...extra]);
  if (r.code !== 0) throw new Error(`stats --json exited ${String(r.code)}: ${r.err}`);
  return JSON.parse(r.out) as StatsJson;
}

export interface FileFingerprint {
  exists: boolean;
  sha256: string | null;
  mtimeMs: number | null;
}

export function fingerprint(file: string): FileFingerprint {
  if (!fs.existsSync(file)) return { exists: false, sha256: null, mtimeMs: null };
  return {
    exists: true,
    sha256: createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
    mtimeMs: fs.statSync(file).mtimeMs,
  };
}

/** Compact JSON length of an MCP result's structuredContent: the measure used by PLAN AC7. */
export function structuredChars(call: { structuredContent?: unknown }): number {
  return JSON.stringify(call.structuredContent).length;
}
