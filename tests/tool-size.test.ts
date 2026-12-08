import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "../src/config";
import { createServer } from "../src/server";
import { openService } from "../src/service/open";
import { toolListChars } from "../src/tools/size";
import { BUN } from "./helpers/bun";
import { testEnv } from "./helpers/env";
import { AGENTS, initRepoHandoffs } from "./helpers/serviceSetup";
import { tmpRepo } from "./helpers/tmpRepo";

const PROJECT_ROOT = path.join(import.meta.dir, "..");
const BIN = path.join(PROJECT_ROOT, "src/bin.ts");
const SIZE_LINE = /^handproof: tool list is \d+ characters \(about \d+ tokens at chars\/4\)$/;

async function runServe(
  repoDir: string,
  extra: Record<string, string>,
): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([BUN, BIN, "serve"], {
    cwd: PROJECT_ROOT,
    env: testEnv({
      HANDPROOF_REPO: repoDir,
      HANDPROOF_AGENT: AGENTS.cursorImpl.name,
      HANDPROOF_HARNESS: AGENTS.cursorImpl.harness,
      ...extra,
    }),
    stdin: "ignore", // closed stdin: serve exits on EOF
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => {
    proc.kill();
  }, 20_000);
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  return { code, out, err };
}

describe("tool list size (AC12)", () => {
  test("toolListChars equals the length of the listed tools JSON, within 1%", async () => {
    const repo = tmpRepo();
    try {
      const paths = initRepoHandoffs(repo);
      const config = loadConfig(paths);
      const handle = openService({ paths, config, agent: AGENTS.planner });
      const build = () =>
        createServer({ paths, config, agent: AGENTS.planner, service: handle.service, tasks: handle.tasks });
      try {
        const measured = await toolListChars(build());

        const server = build();
        const [ct, st] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "size-test", version: "0.0.1" });
        await server.connect(st);
        await client.connect(ct);
        const actual = JSON.stringify((await client.listTools()).tools).length;
        await client.close();
        await server.close();

        expect(actual).toBeGreaterThan(1000);
        expect(Math.abs(measured - actual)).toBeLessThanOrEqual(actual * 0.01);
      } finally {
        handle.close();
      }
    } finally {
      repo.cleanup();
    }
  });

  test("toolListChars leaves the measured server reusable by the caller's own build", async () => {
    // A second measurement of an identical server gives the same number (no state leaks).
    const repo = tmpRepo();
    try {
      const paths = initRepoHandoffs(repo);
      const config = loadConfig(paths);
      const handle = openService({ paths, config, agent: AGENTS.planner });
      try {
        const mk = () => createServer({ paths, config, agent: AGENTS.planner, service: handle.service });
        expect(await toolListChars(mk())).toBe(await toolListChars(mk()));
      } finally {
        handle.close();
      }
    } finally {
      repo.cleanup();
    }
  });

  test("HANDPROOF_LOG_SIZES=1 serve writes exactly one size line to stderr and nothing to stdout", async () => {
    const repo = tmpRepo();
    try {
      initRepoHandoffs(repo);
      const r = await runServe(repo.dir, { HANDPROOF_LOG_SIZES: "1" });
      expect(r.code).toBe(0);
      expect(r.out).toBe("");
      const lines = r.err.split("\n").filter((l) => l !== "");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(SIZE_LINE);
      const m = /is (\d+) characters \(about (\d+) tokens/.exec(lines[0] ?? "");
      expect(Number(m?.[2])).toBe(Math.ceil(Number(m?.[1]) / 4));
      expect(r.err.endsWith("\n")).toBe(true);
    } finally {
      repo.cleanup();
    }
  });

  test("without HANDPROOF_LOG_SIZES (or with another value) no size line is written", async () => {
    const repo = tmpRepo();
    try {
      initRepoHandoffs(repo);
      for (const extra of [{}, { HANDPROOF_LOG_SIZES: "0" }, { HANDPROOF_LOG_SIZES: "true" }] as Record<string, string>[]) {
        const r = await runServe(repo.dir, extra);
        expect(r.code).toBe(0);
        expect(r.err).not.toContain("tool list is");
        expect(r.out).toBe("");
      }
    } finally {
      repo.cleanup();
    }
  });
});
