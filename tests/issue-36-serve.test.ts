import { describe, expect, test } from "bun:test";
import type { FileSink } from "bun";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { loadConfig, type Config } from "../src/config";
import { openService } from "../src/service/open";
import { platformHostId } from "../src/service/liveness";
import {
  activeCheckPids,
  killActiveChecks,
  runCommand,
} from "../src/verify/command";
import {
  criteriaFor,
  implementHandoffInput,
  initPhase2Repo,
} from "./helpers/phase2Setup";
import { AGENTS, initRepoHandoffs } from "./helpers/serviceSetup";
import { BUN } from "./helpers/bun";
import { testEnv } from "./helpers/env";
import { processGone } from "./helpers/process";
import { removeDir, tmpDir } from "./helpers/tmp";
import { tmpRepo, type TmpRepo } from "./helpers/tmpRepo";

const PROJECT_ROOT = path.join(import.meta.dir, "..");
const BIN = path.join(PROJECT_ROOT, "src/bin.ts");
const SUMMARY =
  "Implemented auth ok marker file under src/auth and kept edits inside the allowed scope.";

const PIDFILE = ".handproof/check.pids";

const SERVE_CONFIG: Config = {
  leaseMinutes: 30,
  checks: {
    okfile: { run: "test -f src/auth/ok.txt", timeoutSec: 60 },
    slowgroup: {
      run: `sh -c "sleep 30 & echo $$ $! > ${PIDFILE}; wait"`,
      timeoutSec: 120,
    },
  },
};

const SIGKILL_LONG_CONFIG: Config = {
  leaseMinutes: 30,
  checks: {
    okfile: { run: "test -f src/auth/ok.txt", timeoutSec: 60 },
    slowgroup: {
      run: `sh -c "sleep 30 & echo $$ $! > ${PIDFILE}; wait"`,
      timeoutSec: 120,
    },
  },
};

function handoffInput() {
  return {
    ...implementHandoffInput([
      { id: "ac1", description: "Slow check runs during submit.", check: "slowgroup" },
    ]),
    scope: { allowed: ["src/auth/**"], forbidden: [] },
  };
}

function parsePidfile(repoDir: string): { shPid: number; sleepPid: number } | null {
  const file = path.join(repoDir, PIDFILE);
  if (!fs.existsSync(file)) return null;
  const parts = fs.readFileSync(file, "utf8").trim().split(/\s+/);
  if (parts.length < 2) return null;
  const shPid = Number(parts[0]);
  const sleepPid = Number(parts[1]);
  if (!Number.isFinite(shPid) || !Number.isFinite(sleepPid)) return null;
  return { shPid, sleepPid };
}

async function waitForCheckPids(repoDir: string, budgetMs = 3000): Promise<{ shPid: number; sleepPid: number }> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const parsed = parsePidfile(repoDir);
    if (parsed !== null) {
      try {
        process.kill(parsed.sleepPid, 0);
        return parsed;
      } catch {
        /* not ready */
      }
    }
    if (Date.now() >= deadline) throw new Error("pidfile not ready");
    await Bun.sleep(20);
  }
}

function killProcessGroup(shPid: number): void {
  try {
    process.kill(-shPid, "SIGKILL");
  } catch {
    /* already dead */
  }
}

function stdinSink(proc: ReturnType<typeof Bun.spawn>): FileSink {
  const stdin = proc.stdin;
  if (stdin === undefined || typeof stdin === "number") {
    throw new Error("expected piped stdin on server process");
  }
  return stdin;
}

function spawnServe(repoDir: string, stdin: "ignore" | "pipe" = "pipe"): ReturnType<typeof Bun.spawn> {
  return Bun.spawn([BUN, BIN, "serve"], {
    cwd: PROJECT_ROOT,
    env: testEnv({
      HANDPROOF_REPO: repoDir,
      HANDPROOF_AGENT: AGENTS.cursorImpl.name,
      HANDPROOF_HARNESS: AGENTS.cursorImpl.harness,
    }),
    stdin,
    stdout: "pipe",
    stderr: "pipe",
  });
}

/** Minimal newline-delimited JSON-RPC over a server we already spawned. */
async function mcpOnProc(proc: ReturnType<typeof Bun.spawn>): Promise<Client> {
  const encoder = new TextEncoder();
  let buf = "";
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let nextId = 1;

  const flush = (): void => {
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim() === "") continue;
      const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown };
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        if (p === undefined) continue;
        pending.delete(msg.id);
        if (msg.error !== undefined) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    }
  };

  const stdin = stdinSink(proc);

  void (async () => {
    const out = proc.stdout;
    for await (const chunk of out as AsyncIterable<Uint8Array>) {
      buf += new TextDecoder().decode(chunk);
      flush();
    }
    for (const [, p] of pending) {
      p.reject(new Error("server stdout closed"));
    }
    pending.clear();
  })();

  const request = (method: string, params?: unknown): Promise<unknown> => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      void stdin.write(encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`));
    });
  };

  const client = {
    async callTool(args: { name: string; arguments: Record<string, unknown> }) {
      const result = (await request("tools/call", {
        name: args.name,
        arguments: args.arguments,
      })) as { content: { type: string; text: string }[]; structuredContent?: unknown; isError?: boolean };
      return result;
    },
    close() {
      void stdin.end();
    },
  } as unknown as Client;

  await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "issue-36", version: "0.0.1" },
  });
  void stdin.write(
    encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`),
  );
  return client;
}

function createSlowHandoff(repo: TmpRepo): string {
  const paths = initRepoHandoffs(repo);
  const config = loadConfig(paths);
  const planner = openService({ paths, config, agent: AGENTS.planner });
  const created = planner.service.create(handoffInput());
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error("create failed");
  const id = created.value.handoff.id;
  planner.close();
  fs.mkdirSync(path.join(repo.dir, "src", "auth"), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, "src", "auth", "ok.txt"), "ok\n");
  return id;
}

describe("issue #36 serve and check registry (AC 15–18)", () => {
  test(
    "AC15: killActiveChecks in-process",
    async () => {
      const cwd = tmpDir("issue36-kill-");
      const pidfile = path.join(cwd, "pids");
      try {
        const run = runCommand(
          ["sh", "-c", `sleep 30 & echo $$ $! > ${pidfile}; wait`],
          { cwd, timeoutMs: 60_000 },
        );
        const deadline = Date.now() + 3000;
        let shPid: number;
        let sleepPid: number;
        for (;;) {
          if (fs.existsSync(pidfile)) {
            const parts = fs.readFileSync(pidfile, "utf8").trim().split(/\s+/);
            if (parts.length >= 2) {
              const nextSh = Number(parts[0]);
              const nextSleep = Number(parts[1]);
              try {
                process.kill(nextSleep, 0);
                shPid = nextSh;
                sleepPid = nextSleep;
                break;
              } catch {
                /* */
              }
            }
          }
          if (Date.now() >= deadline) throw new Error("pidfile timeout");
          await Bun.sleep(20);
        }
        expect(activeCheckPids()).toEqual([shPid]);
        killActiveChecks();
        const outcome = await run;
        expect(outcome.timedOut).toBe(false);
        expect(outcome.signal).toBe("SIGKILL");
        expect(await processGone(sleepPid)).toBe(true);
        expect(activeCheckPids()).toEqual([]);
        killActiveChecks();
      } finally {
        removeDir(cwd);
      }
    },
    { timeout: 15_000 },
  );

  test.skipIf(platformHostId() === null)(
    "AC16: SIGTERM mid-check — no orphans; next get interrupts verifier_gone",
    async () => {
      const repo = tmpRepo();
      let shPid: number | undefined;
      let serverProc: ReturnType<typeof Bun.spawn> | undefined;
      try {
        initPhase2Repo(repo, SERVE_CONFIG);
        const id = createSlowHandoff(repo);

        serverProc = spawnServe(repo.dir);
        const serverPid = serverProc.pid;
        const mcp = await mcpOnProc(serverProc);

        await mcp.callTool({ name: "handoff_claim", arguments: { id } });
        void mcp
          .callTool({
            name: "handoff_submit",
            arguments: { id, summary: SUMMARY, criteria: criteriaFor(["ac1"]) },
          })
          .catch(() => {});

        const pids = await waitForCheckPids(repo.dir);
        shPid = pids.shPid;
        const sleepPid = pids.sleepPid;

        const paths = initRepoHandoffs(repo);
        const config = loadConfig(paths);
        const reader = openService({ paths, config, agent: AGENTS.planner });
        const before = reader.service.get(id);
        expect(before.ok).toBe(true);
        if (before.ok) expect(before.value.handoff.status).toBe("submitted");
        reader.close();

        process.kill(serverPid, "SIGTERM");
        expect(await processGone(sleepPid)).toBe(true);
        expect(await processGone(serverPid)).toBe(true);

        const afterSvc = openService({ paths, config, agent: AGENTS.planner });
        const after = afterSvc.service.get(id);
        expect(after.ok).toBe(true);
        if (!after.ok) return;
        expect(after.value.handoff.status).toBe("changes_requested");
        const interrupted = afterSvc.repo
          .events(id)
          .filter((e) => e.type === "verification_interrupted");
        expect(interrupted.some((e) => e.data.reason === "verifier_gone")).toBe(true);
        void mcp.close();
        afterSvc.close();
      } finally {
        if (shPid !== undefined) killProcessGroup(shPid);
        if (serverProc !== undefined && !(await processGone(serverProc.pid))) {
          try {
            process.kill(serverProc.pid, "SIGKILL");
          } catch {
            /* */
          }
        }
        repo.cleanup();
      }
    },
    { timeout: 15_000 },
  );

  test.skipIf(platformHostId() === null)(
    "AC17: SIGKILL mid-check — next get interrupts before the deadline",
    async () => {
      const repo = tmpRepo();
      let shPid: number | undefined;
      let serverProc: ReturnType<typeof Bun.spawn> | undefined;
      try {
        initPhase2Repo(repo, SIGKILL_LONG_CONFIG);
        const id = createSlowHandoff(repo);

        serverProc = spawnServe(repo.dir);
        const serverPid = serverProc.pid;
        const mcp = await mcpOnProc(serverProc);

        await mcp.callTool({ name: "handoff_claim", arguments: { id } });
        const beforeSubmit = Date.now();
        void mcp
          .callTool({
            name: "handoff_submit",
            arguments: { id, summary: SUMMARY, criteria: criteriaFor(["ac1"]) },
          })
          .catch(() => {});

        await waitForCheckPids(repo.dir);
        shPid = parsePidfile(repo.dir)?.shPid;

        process.kill(serverPid, "SIGKILL");
        expect(await processGone(serverPid)).toBe(true);

        const paths = initRepoHandoffs(repo);
        const config = loadConfig(paths);
        const reader = openService({ paths, config, agent: AGENTS.planner });
        const got = reader.service.get(id);
        expect(got.ok).toBe(true);
        if (!got.ok) return;
        expect(got.value.handoff.status).toBe("changes_requested");
        const submitted = reader.repo.events(id).find((e) => e.type === "submitted");
        expect(submitted).toBeDefined();
        const deadline = submitted?.data.deadline;
        expect(deadline).toBeTypeOf("string");
        if (typeof deadline !== "string") throw new Error("submitted deadline missing");
        const slowCheck = SIGKILL_LONG_CONFIG.checks.slowgroup;
        if (slowCheck === undefined) throw new Error("slowgroup check missing from config");
        const verificationMs = (slowCheck.timeoutSec + 60) * 1000;
        expect(Date.parse(deadline)).toBeGreaterThanOrEqual(beforeSubmit + verificationMs);
        expect(Date.parse(deadline)).toBeGreaterThan(Date.now());
        const ev = reader.repo.events(id).find((e) => e.type === "verification_interrupted");
        expect(ev?.data.reason).toBe("verifier_gone");
        reader.close();
        void mcp.close();
      } finally {
        if (shPid !== undefined) killProcessGroup(shPid);
        repo.cleanup();
      }
    },
    { timeout: 15_000 },
  );

  for (const signal of ["SIGHUP", "SIGINT"] as const) {
    test.skipIf(platformHostId() === null)(
      `AC18: ${signal} kills check processes`,
      async () => {
        const repo = tmpRepo();
        let shPid: number | undefined;
        let serverProc: ReturnType<typeof Bun.spawn> | undefined;
        try {
          initPhase2Repo(repo, SERVE_CONFIG);
          const id = createSlowHandoff(repo);

          serverProc = spawnServe(repo.dir);
          const serverPid = serverProc.pid;
          const mcp = await mcpOnProc(serverProc);

          await mcp.callTool({ name: "handoff_claim", arguments: { id } });
          void mcp
            .callTool({
              name: "handoff_submit",
              arguments: { id, summary: SUMMARY, criteria: criteriaFor(["ac1"]) },
            })
            .catch(() => {});

          const pids = await waitForCheckPids(repo.dir);
          shPid = pids.shPid;
          process.kill(serverPid, signal);
          expect(await processGone(pids.sleepPid)).toBe(true);
          expect(await processGone(serverPid)).toBe(true);
          void mcp.close();
        } finally {
          if (shPid !== undefined) killProcessGroup(shPid);
          repo.cleanup();
        }
      },
      { timeout: 15_000 },
    );
  }

  test.skipIf(platformHostId() === null)(
    "AC18: stdin end kills check processes",
    async () => {
      const repo = tmpRepo();
      let shPid: number | undefined;
      let serverProc: ReturnType<typeof Bun.spawn> | undefined;
      try {
        initPhase2Repo(repo, SERVE_CONFIG);
        const paths = initRepoHandoffs(repo);
        const config = loadConfig(paths);
        const planner = openService({ paths, config, agent: AGENTS.planner });
        const created = planner.service.create(handoffInput());
        expect(created.ok).toBe(true);
        if (!created.ok) return;
        const id = created.value.handoff.id;
        planner.close();
        fs.mkdirSync(path.join(repo.dir, "src", "auth"), { recursive: true });
        fs.writeFileSync(path.join(repo.dir, "src", "auth", "ok.txt"), "ok\n");

        serverProc = spawnServe(repo.dir, "pipe");
        const encoder = new TextEncoder();
        const stdin = stdinSink(serverProc);
        const send = (obj: unknown) => {
          void stdin.write(encoder.encode(`${JSON.stringify(obj)}\n`));
        };
        send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "stdin-end", version: "0.0.1" },
          },
        });
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        send({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "handoff_claim",
            arguments: { id },
          },
        });
        send({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "handoff_submit",
            arguments: { id, summary: SUMMARY, criteria: criteriaFor(["ac1"]) },
          },
        });

        const pids = await waitForCheckPids(repo.dir);
        shPid = pids.shPid;
        void stdin.end();
        expect(await processGone(pids.sleepPid)).toBe(true);
        expect(await processGone(serverProc.pid)).toBe(true);
      } finally {
        if (shPid !== undefined) killProcessGroup(shPid);
        if (serverProc !== undefined && !(await processGone(serverProc.pid))) {
          try {
            process.kill(serverProc.pid, "SIGKILL");
          } catch {
            /* */
          }
        }
        repo.cleanup();
      }
    },
    { timeout: 15_000 },
  );
});