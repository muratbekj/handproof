import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadConfig, type Config } from "../src/config";
import type { AgentRef } from "../src/schema/handoff";
import { openService } from "../src/service/open";
import {
  currentVerifier,
  parseProcStat,
  parseVerifier,
  platformHostId,
  startToken,
  verifierLiveness,
  type Verifier,
} from "../src/service/liveness";
import {
  AGENTS,
  initRepoHandoffs,
  writeConfig,
  type ServiceHandle,
} from "./helpers/serviceSetup";
import {
  criteriaFor,
  implementHandoffInput,
  initPhase2Repo,
  withPhase2Clock,
} from "./helpers/phase2Setup";
import { tmpRepo } from "./helpers/tmpRepo";

const TEST_HOST = "test-host";
const SUMMARY =
  "Implemented auth ok marker file under src/auth and kept edits inside the allowed scope.";

const PHASE2_HOST_CONFIG: Config = {
  leaseMinutes: 30,
  checks: {
    pass: { run: "true", timeoutSec: 60 },
    okfile: { run: "test -f src/auth/ok.txt", timeoutSec: 60 },
    test: { run: "test -f src/auth/ok.txt", timeoutSec: 60 },
  },
};

function openWithHost(
  repo: ReturnType<typeof tmpRepo>,
  agent: AgentRef,
  now: () => Date,
  hostId: () => string | null,
): ServiceHandle {
  const paths = initRepoHandoffs(repo);
  writeConfig(paths, PHASE2_HOST_CONFIG);
  const config = loadConfig(paths);
  const handle = openService({ paths, config, agent, now, hostId });
  return { ...handle, paths, config, agent };
}

function deadlineOneHour(now: () => Date): string {
  return new Date(now().getTime() + 60 * 60_000).toISOString();
}

function leaseAfterTick(now: () => Date, leaseMinutes: number): string {
  return new Date(now().getTime() + leaseMinutes * 60_000).toISOString();
}

function claimImplementHandoff(
  repo: ReturnType<typeof tmpRepo>,
  now: () => Date,
  hostId: () => string | null = () => TEST_HOST,
): { id: string; claimBy: string; deadline: string } {
  initPhase2Repo(repo, PHASE2_HOST_CONFIG);
  const planner = openWithHost(repo, AGENTS.planner, now, hostId);
  const created = planner.service.create(implementHandoffInput());
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error("create failed");
  const id = created.value.handoff.id;
  planner.close();

  const worker = openWithHost(repo, AGENTS.cursorImpl, now, hostId);
  expect(worker.service.claim(id).ok).toBe(true);
  fs.mkdirSync(path.join(repo.dir, "src", "auth"), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, "src", "auth", "ok.txt"), "ok\n");
  const deadline = deadlineOneHour(now);
  worker.repo.transitionState(
    id,
    { status: "claimed", claimBy: AGENTS.cursorImpl.name },
    {
      status: "submitted",
      claim: { by: AGENTS.cursorImpl, leaseUntil: deadline },
      updatedAt: now().toISOString(),
    },
    {
      at: now().toISOString(),
      actor: AGENTS.cursorImpl.name,
      type: "submitted",
      data: { summary: SUMMARY, commits: [], deadline },
    },
  );
  worker.close();
  return { id, claimBy: AGENTS.cursorImpl.name, deadline };
}

function seedSubmittedWithVerifier(
  repo: ReturnType<typeof tmpRepo>,
  now: () => Date,
  verifier: Verifier,
  hostId: () => string | null = () => TEST_HOST,
): { id: string; claimBy: string; deadline: string } {
  const { id, claimBy, deadline } = claimImplementHandoff(repo, now, hostId);
  const worker = openWithHost(repo, AGENTS.cursorImpl, now, hostId);
  worker.repo.transitionState(
    id,
    { status: "submitted", claimBy },
    {
      status: "submitted",
      claim: { by: AGENTS.cursorImpl, leaseUntil: deadline },
      updatedAt: now().toISOString(),
    },
    {
      at: now().toISOString(),
      actor: AGENTS.cursorImpl.name,
      type: "submitted",
      data: { summary: SUMMARY, commits: [], deadline, verifier },
    },
  );
  worker.close();
  return { id, claimBy, deadline };
}

async function reapSleepPid(): Promise<{ pid: number; token: string }> {
  const proc = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  const pid = proc.pid;
  const token = startToken(pid);
  expect(token).not.toBeNull();
  if (token === null) throw new Error("expected startToken for sleep child");
  process.kill(pid, "SIGKILL");
  await proc.exited;
  let esrch = false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    esrch = (err as NodeJS.ErrnoException).code === "ESRCH";
  }
  expect(esrch).toBe(true);
  return { pid, token };
}

function interruptEvents(repo: ServiceHandle["repo"], id: string) {
  return repo.events(id).filter((e) => e.type === "verification_interrupted");
}

describe("issue #36 liveness — service (AC 1–10)", () => {
  test("AC1: submit records verifier when hostId is set; omits it when null", async () => {
    await withPhase2Clock(async (now) => {
      const repo = tmpRepo();
      try {
        initPhase2Repo(repo, PHASE2_HOST_CONFIG);
        const paths = initRepoHandoffs(repo);
        writeConfig(paths, PHASE2_HOST_CONFIG);
        const config = loadConfig(paths);

        const planner = openService({ paths, config, agent: AGENTS.planner, now });
        const created = planner.service.create(implementHandoffInput());
        expect(created.ok).toBe(true);
        if (!created.ok) return;
        const id = created.value.handoff.id;
        planner.close();

        const worker = openService({
          paths,
          config,
          agent: AGENTS.cursorImpl,
          now,
          hostId: () => TEST_HOST,
        });
        expect(worker.service.claim(id).ok).toBe(true);
        fs.mkdirSync(path.join(repo.dir, "src", "auth"), { recursive: true });
        fs.writeFileSync(path.join(repo.dir, "src", "auth", "ok.txt"), "ok\n");

        const done = await worker.service.submit(id, {
          summary: SUMMARY,
          criteria: criteriaFor(["ac1"]),
        });
        expect(done.ok).toBe(true);
        if (!done.ok) return;

        const submitted = worker.repo.events(id).find((e) => e.type === "submitted");
        expect(submitted).toBeDefined();
        if (submitted === undefined) throw new Error("missing submitted event");
        const data = submitted.data;
        expect(data.summary).toBe(SUMMARY);
        expect(data.commits).toEqual([]);
        expect(data.deadline).toBeTypeOf("string");
        expect(data.verifier).toEqual({
          pid: process.pid,
          host: TEST_HOST,
          startedAt: startToken(process.pid),
        });
        worker.close();

        const repo2 = tmpRepo();
        try {
          initPhase2Repo(repo2, PHASE2_HOST_CONFIG);
          const paths2 = initRepoHandoffs(repo2);
          writeConfig(paths2, PHASE2_HOST_CONFIG);
          const config2 = loadConfig(paths2);
          const p2 = openService({ paths: paths2, config: config2, agent: AGENTS.planner, now });
          const c2 = p2.service.create(implementHandoffInput());
          expect(c2.ok).toBe(true);
          if (!c2.ok) return;
          const id2 = c2.value.handoff.id;
          p2.close();
          const w2 = openService({
            paths: paths2,
            config: config2,
            agent: AGENTS.cursorImpl,
            now,
            hostId: () => null,
          });
          expect(w2.service.claim(id2).ok).toBe(true);
          fs.mkdirSync(path.join(repo2.dir, "src", "auth"), { recursive: true });
          fs.writeFileSync(path.join(repo2.dir, "src", "auth", "ok.txt"), "ok\n");
          const done2 = await w2.service.submit(id2, {
            summary: SUMMARY,
            criteria: criteriaFor(["ac1"]),
          });
          expect(done2.ok).toBe(true);
          if (!done2.ok) return;
          const ev = w2.repo.events(id2).find((e) => e.type === "submitted");
          expect(ev).toBeDefined();
          if (ev === undefined) throw new Error("missing submitted event");
          expect(ev.data).not.toHaveProperty("verifier");
          w2.close();
        } finally {
          repo2.cleanup();
        }
      } finally {
        repo.cleanup();
      }
    });
  });

  test("AC2: dead pid on same host → changes_requested before deadline", async () => {
    await withPhase2Clock(async (now) => {
      const repo = tmpRepo();
      try {
        const { pid, token } = await reapSleepPid();
        const { id, claimBy, deadline } = seedSubmittedWithVerifier(repo, now, {
          pid,
          host: TEST_HOST,
          startedAt: token,
        });

        const reader = openWithHost(repo, AGENTS.planner, now, () => TEST_HOST);
        expect(reader.service.get(id).ok).toBe(true);
        const row = reader.repo.get(id);
        expect(row?.status).toBe("changes_requested");
        expect(row?.claim?.by.name).toBe(claimBy);
        expect(row?.claim?.leaseUntil).toBe(leaseAfterTick(now, PHASE2_HOST_CONFIG.leaseMinutes));

        const events = interruptEvents(reader.repo, id);
        expect(events).toHaveLength(1);
        const interrupted = events[0];
        if (interrupted === undefined) throw new Error("expected verification_interrupted");
        expect(interrupted.actor).toBe("system");
        expect(interrupted.data).toEqual({
          claimBy,
          deadline,
          leaseUntil: leaseAfterTick(now, PHASE2_HOST_CONFIG.leaseMinutes),
          reason: "verifier_gone",
          pid,
          host: TEST_HOST,
        });
        reader.close();
      } finally {
        repo.cleanup();
      }
    });
  });

  test("AC3: live verifier is not interrupted across get, list, statuses", () => {
    withPhase2Clock((now) => {
      const repo = tmpRepo();
      try {
        const verifier = currentVerifier(TEST_HOST);
        expect(verifier).not.toBeNull();
        if (verifier === null) return;
        const { id } = seedSubmittedWithVerifier(repo, now, verifier);

        const reader = openWithHost(repo, AGENTS.planner, now, () => TEST_HOST);
        expect(reader.service.get(id).ok).toBe(true);
        expect(reader.repo.get(id)?.status).toBe("submitted");
        expect(reader.service.list({ status: ["submitted"] }).ok).toBe(true);
        const st = reader.service.statuses([id]);
        expect(st.ok).toBe(true);
        if (st.ok) expect(st.value[id]).toBe("submitted");
        expect(interruptEvents(reader.repo, id)).toHaveLength(0);
        reader.close();
      } finally {
        repo.cleanup();
      }
    });
  });

  test("AC4: pid reuse (wrong start token) → interrupted with verifier_gone", () => {
    withPhase2Clock((now) => {
      const repo = tmpRepo();
      try {
        const bogusStart =
          process.platform === "darwin" ? "darwin:0.0" : process.platform === "linux" ? "linux:0" : "darwin:0.0";
        const { id } = seedSubmittedWithVerifier(repo, now, {
          pid: process.pid,
          host: TEST_HOST,
          startedAt: bogusStart,
        });

        const reader = openWithHost(repo, AGENTS.planner, now, () => TEST_HOST);
        expect(reader.service.get(id).ok).toBe(true);
        expect(reader.repo.get(id)?.status).toBe("changes_requested");
        const ev = interruptEvents(reader.repo, id)[0];
        expect(ev?.data.reason).toBe("verifier_gone");
        reader.close();
      } finally {
        repo.cleanup();
      }
    });
  });

  test("AC5: foreign host ignored; deadline path has no reason", async () => {
    await withPhase2Clock(async (now, advance) => {
      const repo = tmpRepo();
      try {
        const { pid, token } = await reapSleepPid();
        const { id, deadline } = seedSubmittedWithVerifier(repo, now, {
          pid,
          host: "other-host",
          startedAt: token,
        });

        const reader = openWithHost(repo, AGENTS.planner, now, () => TEST_HOST);
        expect(reader.service.get(id).ok).toBe(true);
        expect(reader.repo.get(id)?.status).toBe("submitted");

        advance(61);
        expect(reader.service.get(id).ok).toBe(true);
        expect(reader.repo.get(id)?.status).toBe("changes_requested");
        const ev = interruptEvents(reader.repo, id)[0];
        expect(ev?.data).toEqual({
          claimBy: AGENTS.cursorImpl.name,
          deadline,
          leaseUntil: leaseAfterTick(now, PHASE2_HOST_CONFIG.leaseMinutes),
        });
        expect(ev?.data).not.toHaveProperty("reason");
        reader.close();
      } finally {
        repo.cleanup();
      }
    });
  });

  test("AC6: no verifier record → stays submitted", () => {
    withPhase2Clock((now) => {
      const repo = tmpRepo();
      try {
        const { id } = claimImplementHandoff(repo, now);
        const reader = openWithHost(repo, AGENTS.planner, now, () => TEST_HOST);
        expect(reader.service.get(id).ok).toBe(true);
        expect(reader.repo.get(id)?.status).toBe("submitted");
        expect(interruptEvents(reader.repo, id)).toHaveLength(0);
        reader.close();
      } finally {
        repo.cleanup();
      }
    });
  });

  test("AC7: malformed verifier → parseVerifier null and row stays submitted", async () => {
    await withPhase2Clock(async (now) => {
      const { pid, token } = await reapSleepPid();
      const host = TEST_HOST;
      const goodPid = pid;
      const startedAt = token;
      const cases: unknown[] = [
        { pid: "123", host, startedAt },
        { pid: 0, host, startedAt },
        { pid: -5, host, startedAt },
        { pid: 1.5, host, startedAt },
        { pid: goodPid, startedAt },
        { pid: goodPid, host: "", startedAt },
        null,
        "x",
      ];
      for (const value of cases) {
        expect(parseVerifier(value)).toBeNull();
        const repo = tmpRepo();
        try {
          const { id, claimBy, deadline } = claimImplementHandoff(repo, now);
          const worker = openWithHost(repo, AGENTS.cursorImpl, now, () => TEST_HOST);
          const claim = worker.repo.get(id)?.claim;
          expect(claim).toBeDefined();
          if (claim === undefined) throw new Error("missing claim");
          worker.repo.transitionState(
            id,
            { status: "submitted", claimBy },
            {
              status: "submitted",
              claim,
              updatedAt: now().toISOString(),
            },
            {
              at: now().toISOString(),
              actor: AGENTS.cursorImpl.name,
              type: "submitted",
              data: { summary: SUMMARY, commits: [], deadline, verifier: value },
            },
          );
          worker.close();

          const reader = openWithHost(repo, AGENTS.planner, now, () => TEST_HOST);
          expect(reader.service.get(id).ok).toBe(true);
          expect(reader.repo.get(id)?.status).toBe("submitted");
          expect(interruptEvents(reader.repo, id)).toHaveLength(0);
          reader.close();
        } finally {
          repo.cleanup();
        }
      }
    });
  });

  test("AC8: service with hostId null never interrupts early", async () => {
    await withPhase2Clock(async (now) => {
      const repo = tmpRepo();
      try {
        const { pid, token } = await reapSleepPid();
        const { id } = seedSubmittedWithVerifier(
          repo,
          now,
          { pid, host: TEST_HOST, startedAt: token },
          () => null,
        );

        const reader = openWithHost(repo, AGENTS.planner, now, () => null);
        expect(reader.service.get(id).ok).toBe(true);
        expect(reader.repo.get(id)?.status).toBe("submitted");
        reader.close();
      } finally {
        repo.cleanup();
      }
    });
  });

  test("AC9: statuses (wait path) interrupts dead verifier", async () => {
    await withPhase2Clock(async (now) => {
      const repo = tmpRepo();
      try {
        const { pid, token } = await reapSleepPid();
        const { id } = seedSubmittedWithVerifier(repo, now, {
          pid,
          host: TEST_HOST,
          startedAt: token,
        });

        const reader = openWithHost(repo, AGENTS.planner, now, () => TEST_HOST);
        const out = reader.service.statuses([id]);
        expect(out.ok).toBe(true);
        if (!out.ok) return;
        expect(out.value[id]).toBe("changes_requested");
        expect(interruptEvents(reader.repo, id)).toHaveLength(1);
        reader.close();
      } finally {
        repo.cleanup();
      }
    });
  });

  test("AC10: two readers → exactly one verification_interrupted event", async () => {
    await withPhase2Clock(async (now) => {
      const repo = tmpRepo();
      try {
        const { pid, token } = await reapSleepPid();
        const { id } = seedSubmittedWithVerifier(repo, now, {
          pid,
          host: TEST_HOST,
          startedAt: token,
        });

        const a = openWithHost(repo, AGENTS.planner, now, () => TEST_HOST);
        const b = openWithHost(repo, AGENTS.humanMj, now, () => TEST_HOST);
        expect(a.service.get(id).ok).toBe(true);
        expect(b.service.get(id).ok).toBe(true);
        expect(interruptEvents(a.repo, id)).toHaveLength(1);
        a.close();
        b.close();
      } finally {
        repo.cleanup();
      }
    });
  });
});

describe("issue #36 liveness — unit (AC 11–14)", () => {
  test("AC11: verifierLiveness decision table", async () => {
    const { pid, token } = await reapSleepPid();
    expect(
      verifierLiveness({ pid, host: TEST_HOST, startedAt: token }, TEST_HOST),
    ).toBe("gone");

    const live = currentVerifier(TEST_HOST);
    expect(live).not.toBeNull();
    if (live === null) return;
    expect(verifierLiveness(live, TEST_HOST)).toBe("alive");
    expect(verifierLiveness(live, "other-host")).toBe("alive");
    expect(verifierLiveness(live, null)).toBe("alive");
  });

  test.skipIf(process.getuid?.() === 0)(
    "AC11: pid 1 with host match → alive when not root (EPERM)",
    () => {
      expect(verifierLiveness({ pid: 1, host: TEST_HOST, startedAt: "x" }, TEST_HOST)).toBe(
        "alive",
      );
    },
  );

  test("AC12: startToken and currentVerifier", async () => {
    const t1 = startToken(process.pid);
    const t2 = startToken(process.pid);
    expect(t1).not.toBeNull();
    expect(t1).toBe(t2);
    if (t1 === null) throw new Error("expected startToken for self");
    if (process.platform === "darwin") expect(t1.startsWith("darwin:")).toBe(true);
    if (process.platform === "linux") expect(t1.startsWith("linux:")).toBe(true);

    const { pid } = await reapSleepPid();
    expect(startToken(pid)).toBeNull();
    expect(currentVerifier(null)).toBeNull();
  });

  test("AC13: parseProcStat fixtures", () => {
    const tail = `${"0 ".repeat(18).trim()} 987654`;
    const fixture = `1234 (a) b) c) S ${tail}`;
    expect(parseProcStat(fixture)).toEqual({ state: "S", startTicks: "987654" });
    expect(parseProcStat("garbage")).toBeNull();
    expect(parseProcStat("1 (x) S 1 2")).toBeNull();
  });

  test.skipIf(process.platform !== "linux")("AC13: linux /proc/self/stat and ESRCH", async () => {
    const selfStat = fs.readFileSync("/proc/self/stat", "utf8");
    const parsed = parseProcStat(selfStat);
    expect(parsed).not.toBeNull();
    if (parsed === null) throw new Error("expected /proc/self/stat to parse");
    expect(parsed.state === "R" || parsed.state === "S").toBe(true);

    const { pid } = await reapSleepPid();
    let code: string | undefined;
    try {
      process.kill(pid, 0);
    } catch (err) {
      code = (err as NodeJS.ErrnoException).code;
    }
    expect(code).toBe("ESRCH");
  });

  function hostDigest(raw: string): string {
    return createHmac("sha256", "handproof-host-id-v1").update(raw).digest("hex").slice(0, 32);
  }

  test("AC14: platformHostId format and stability", () => {
    const a = platformHostId();
    const b = platformHostId();
    expect(a).toBe(b);
    if (process.platform === "darwin") {
      expect(a).toMatch(/^darwin:[0-9a-f]{32}$/);
      const res = Bun.spawnSync(["/usr/sbin/ioreg", "-rd1", "-c", "IOPlatformExpertDevice"]);
      const m = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(res.stdout.toString());
      expect(m?.[1]).toBeDefined();
      if (m?.[1] === undefined) throw new Error("IOPlatformUUID not found");
      const uuid = m[1];
      expect(a).toBe(`darwin:${hostDigest(uuid)}`);
      expect(a).not.toContain(uuid);
    }
    if (process.platform === "linux") {
      const paths = ["/etc/machine-id", "/var/lib/dbus/machine-id"];
      const readable = paths.find((p) => {
        try {
          return fs.readFileSync(p, "utf8").trim().length > 0;
        } catch {
          return false;
        }
      });
      if (readable !== undefined) {
        const id = fs.readFileSync(readable, "utf8").trim();
        expect(a).toBe(`linux:${hostDigest(id)}`);
        expect(a).not.toContain(id);
      }
    }
  });
});