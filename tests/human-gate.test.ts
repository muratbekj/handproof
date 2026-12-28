/** Human gates ask for a person at a terminal (issue #41): acceptance criteria 1 to 16. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { main } from "../src/bin";
import { loadConfig } from "../src/config";
import type { Confirm, ConfirmResult } from "../src/confirm";
import { renderTaskResume } from "../src/render/task";
import type { AgentRef } from "../src/schema/handoff";
import type { LeadMove, Task, TaskStatus } from "../src/schema/task";
import { openService } from "../src/service/open";
import type { TaskService } from "../src/service/tasks";
import { runCommand } from "../src/verify/command";
import { BUN } from "./helpers/bun";
import { captureStdoutStderr } from "./helpers/cliCapture";
import { testEnv } from "./helpers/env";
import { initRepoHandoffs } from "./helpers/serviceSetup";
import { VALID_PAYLOADS } from "./helpers/taskFixtures";
import { type TmpRepo, tmpRepo } from "./helpers/tmpRepo";

const ROOT = path.join(import.meta.dir, "..");
const BIN = path.join(ROOT, "src/bin.ts");
const LEAD: AgentRef = { name: "lead", harness: "other" };
const HUMAN: AgentRef = { name: "human-other", harness: "other" };

const IN_CHECK = (command: string): string =>
  `handproof: ${command} is refused inside a check. A person must run it in a terminal.`;
const NO_TERMINAL = (command: string): string =>
  `handproof: ${command} needs a person at a terminal. Run it yourself in a terminal window (over SSH: ssh -t).`;
const MISMATCH = "handproof: the code did not match. Nothing was changed.";
const CHANGED =
  "handproof: the task changed while you were confirming. Nothing was changed. Look at it again, then rerun.";

/** The three commands the rule covers, each as argv for a task id. */
const COMMANDS = [
  { command: "approve", action: "approve", after: "building", argv: (id: string) => ["approve", id, "looks good"] },
  { command: "reject", action: "reject", after: "planning", argv: (id: string) => ["reject", id, "no"] },
  { command: "task cancel", action: "cancel", after: "cancelled", argv: (id: string) => ["task", "cancel", id, "bye"] },
] as const;

let repo: TmpRepo;

beforeEach(() => {
  repo = tmpRepo();
  fs.mkdirSync(path.join(repo.dir, "notes"), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, "notes/RESEARCH.md"), "# r\n");
  fs.writeFileSync(path.join(repo.dir, "notes/PLAN.md"), "# p\n");
});

afterEach(() => {
  repo.cleanup();
});

function must<T>(r: { ok: true; value: T } | { ok: false; error: { message: string } }): T {
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
}

function withTasks<T>(agent: AgentRef, fn: (tasks: TaskService) => T): T {
  const paths = initRepoHandoffs(repo);
  const h = openService({ paths, config: loadConfig(paths), agent });
  try {
    return fn(h.tasks);
  } finally {
    h.close();
  }
}

function move(id: string, to: TaskStatus, key: LeadMove): void {
  withTasks(LEAD, (tasks) => must(tasks.transition(id, to, VALID_PAYLOADS[key])));
}

function taskAtPlanGate(): string {
  const id = withTasks(LEAD, (tasks) => must(tasks.create({ goal: "Add rate limiting to POST /login" }))).id;
  move(id, "researching", "new>researching");
  move(id, "planning", "researching>planning");
  move(id, "awaiting_plan_approval", "planning>awaiting_plan_approval");
  return id;
}

function snapshot(id: string): { task: Task; events: number } {
  return withTasks(LEAD, (tasks) => {
    const r = must(tasks.get(id));
    return { task: r.task, events: r.events.length };
  });
}

function expectUnchanged(id: string, before: { task: Task; events: number }): void {
  const after = snapshot(id);
  expect(after.task.status).toBe(before.task.status);
  expect(after.events).toBe(before.events);
}

type Call = Parameters<Confirm>;

function stub(result: ConfirmResult, during?: () => void): { confirm: Confirm; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    confirm: (...args) => {
      calls.push(args);
      during?.();
      return result;
    },
  };
}

/** Runs main in-process. `confirm` is required: the default one would wait for typing. */
function cli(argv: string[], confirm: Confirm, extra: Record<string, string> = {}) {
  const env = testEnv({ HANDPROOF_REPO: repo.dir, ...extra });
  return captureStdoutStderr(() => main(argv, env, repo.dir, confirm));
}

describe("the confirm step in main", () => {
  test("ac1: confirmed passes the gate, and confirm gets the action, id and status", async () => {
    for (const c of COMMANDS) {
      const id = taskAtPlanGate();
      const s = stub("confirmed");
      const r = await cli(c.argv(id), s.confirm);
      expect(r).toEqual({ code: 0, out: `${id} ${c.after}\n`, err: "" });
      expect(s.calls).toEqual([[c.action, id, "awaiting_plan_approval"]]);
      expect(snapshot(id).task.status).toBe(c.after);
    }
  });

  for (const [ac, result, text] of [
    ["ac2", "no_terminal", NO_TERMINAL],
    ["ac3", "mismatch", () => MISMATCH],
  ] as const) {
    test(`${ac}: ${result} refuses each command and changes nothing`, async () => {
      const id = taskAtPlanGate();
      const before = snapshot(id);
      for (const c of COMMANDS) {
        const r = await cli(c.argv(id), stub(result).confirm);
        expect(r).toEqual({ code: 1, out: "", err: `${text(c.command)}\n` });
        expectUnchanged(id, before);
      }
    });
  }

  test("ac4: HANDPROOF_CHECK refuses each command before confirm", async () => {
    const id = taskAtPlanGate();
    const before = snapshot(id);
    for (const c of COMMANDS) {
      const s = stub("confirmed");
      const r = await cli(c.argv(id), s.confirm, { HANDPROOF_CHECK: "1" });
      expect(r).toEqual({ code: 1, out: "", err: `${IN_CHECK(c.command)}\n` });
      expect(s.calls).toEqual([]);
      expectUnchanged(id, before);
    }
  });

  test("ac5: an agent name is not_permitted and is never asked for a code", async () => {
    const id = taskAtPlanGate();
    const before = snapshot(id);
    const s = stub("confirmed");
    const r = await cli(["approve", id], s.confirm, { HANDPROOF_AGENT: "lead" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("not_permitted");
    expect(s.calls).toEqual([]);
    expectUnchanged(id, before);
  });

  test("ac6: an unknown task is not_found and never asked for a code", async () => {
    taskAtPlanGate();
    const s = stub("confirmed");
    const r = await cli(["approve", "t_nope"], s.confirm);
    expect(r.code).toBe(1);
    expect(r.err).toContain("not_found");
    expect(s.calls).toEqual([]);
  });

  test("ac7: usage errors exit 2 without asking for a code", async () => {
    const id = taskAtPlanGate();
    const s = stub("confirmed");
    expect((await cli(["reject", id], s.confirm)).code).toBe(2);
    expect((await cli(["approve", id, "--rounds", "abc"], s.confirm)).code).toBe(2);
    expect(s.calls).toEqual([]);
  });

  test("ac8: a task that changed while confirming is left alone", async () => {
    const id = taskAtPlanGate();
    const s = stub("confirmed", () => {
      withTasks(HUMAN, (tasks) => must(tasks.reject(id, { comment: "split it" })));
    });
    const r = await cli(["approve", id], s.confirm);
    expect(s.calls).toHaveLength(1);
    expect(r).toEqual({ code: 1, out: "", err: `${CHANGED}\n` });
    expect(snapshot(id).task.status).toBe("planning");
  });

  test("ac9: --rounds at the plan gate is still refused after confirming", async () => {
    const id = taskAtPlanGate();
    const before = snapshot(id);
    const r = await cli(["approve", id, "--rounds", "2"], stub("confirmed").confirm);
    expect(r.code).toBe(1);
    expect(r.err).toContain("rounds only applies to a blocked task");
    expectUnchanged(id, before);
  });
});

/** `env -u ... bun src/bin.ts approve <id>` as a real check, without the named variables. */
function approveInCheck(id: string, unset: string[], timeoutMs: number) {
  const argv = ["env", ...unset.flatMap((name) => ["-u", name]), BUN, BIN, "approve", id];
  return runCommand(argv, { cwd: repo.dir, timeoutMs });
}

describe("checks", () => {
  test("ac10: a check gets HANDPROOF_CHECK=1 and the parent's HANDPROOF_AGENT", async () => {
    const script =
      "console.log(JSON.stringify([process.env.HANDPROOF_CHECK ?? null, process.env.HANDPROOF_AGENT ?? null]))";
    const saved = { agent: process.env.HANDPROOF_AGENT, check: process.env.HANDPROOF_CHECK };
    const restore = (name: string, value: string | undefined) => {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    };
    const seen = async () => {
      const r = await runCommand([BUN, "-e", script], { cwd: repo.dir, timeoutMs: 10_000 });
      return JSON.parse(new TextDecoder().decode(r.output).trim()) as unknown;
    };
    try {
      delete process.env.HANDPROOF_CHECK;
      process.env.HANDPROOF_AGENT = "lead";
      expect(await seen()).toEqual(["1", "lead"]);
      delete process.env.HANDPROOF_AGENT;
      // An inherited value can't replace the mark.
      process.env.HANDPROOF_CHECK = "";
      expect(await seen()).toEqual(["1", null]);
    } finally {
      restore("HANDPROOF_AGENT", saved.agent);
      restore("HANDPROOF_CHECK", saved.check);
    }
  }, 30_000);

  test("ac11: a check can't approve", async () => {
    const id = taskAtPlanGate();
    const before = snapshot(id);
    const r = await approveInCheck(id, ["HANDPROOF_AGENT", "HANDPROOF_REPO"], 30_000);
    expect(new TextDecoder().decode(r.output)).toContain(IN_CHECK("approve"));
    expect(r.exitCode).toBe(1);
    expect(r.timedOut).toBe(false);
    expect(r.durationMs).toBeLessThan(15_000);
    expectUnchanged(id, before);
  }, 40_000);

  test("ac12: a check that removes the mark still can't approve", async () => {
    const id = taskAtPlanGate();
    const before = snapshot(id);
    const r = await approveInCheck(id, ["HANDPROOF_AGENT", "HANDPROOF_REPO", "HANDPROOF_CHECK"], 5000);
    expect(r.exitCode).not.toBe(0);
    expectUnchanged(id, before);
  }, 30_000);
});

/** Runs the real CLI on a pseudo-terminal through `script` and types `answer(code)` at the prompt. */
async function approveOnTerminal(id: string, answer: (code: string) => string) {
  const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  const cmd =
    process.platform === "darwin"
      ? ["script", "-q", "/dev/null", BUN, BIN, "approve", id]
      : ["script", "-qec", [BUN, BIN, "approve", id].map(quote).join(" "), "/dev/null"];
  let output = "";
  let typed = false;
  const decoder = new TextDecoder();
  const terminal = new Bun.Terminal({
    cols: 200,
    rows: 24,
    data: (t, data) => {
      output += decoder.decode(data, { stream: true });
      const code = /Type (\d{4}) to confirm/.exec(output)?.[1];
      if (code !== undefined && !typed) {
        typed = true;
        t.write(`${answer(code)}\n`);
      }
    },
  });
  const proc = Bun.spawn({ cmd, cwd: repo.dir, env: testEnv(), detached: true, terminal });
  const timer = setTimeout(() => {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      proc.kill("SIGKILL");
    }
  }, 10_000);
  try {
    const exitCode = await proc.exited;
    await Bun.sleep(200); // the last output can arrive after the exit
    return { exitCode, output };
  } finally {
    clearTimeout(timer);
    terminal.close();
  }
}

describe("the real CLI", () => {
  test("ac13: with no terminal it refuses", async () => {
    const id = taskAtPlanGate();
    const before = snapshot(id);
    const proc = Bun.spawn({
      cmd: [BUN, BIN, "approve", id],
      cwd: repo.dir,
      env: testEnv(),
      detached: true,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
      killSignal: "SIGKILL",
    });
    const [code, out, err] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect({ code, out, err }).toEqual({ code: 1, out: "", err: `${NO_TERMINAL("approve")}\n` });
    expectUnchanged(id, before);
  }, 30_000);

  test("ac14: a person typing the shown code passes the gate", async () => {
    const id = taskAtPlanGate();
    const r = await approveOnTerminal(id, (code) => code);
    expect(r.output).toContain(`approve ${id} (awaiting_plan_approval)? Type `);
    expect(r.output).toContain(`${id} building`);
    expect(r.exitCode).toBe(0);
    expect(snapshot(id).task.status).toBe("building");
  }, 30_000);

  test("ac14: a wrong code changes nothing", async () => {
    const id = taskAtPlanGate();
    const before = snapshot(id);
    const r = await approveOnTerminal(id, () => "0000");
    expect(r.output).toContain(MISMATCH);
    expect(r.exitCode).toBe(1);
    expectUnchanged(id, before);
  }, 30_000);
});

describe("wording", () => {
  test("ac15: the resume view at each gate says no MCP tool can pass it", () => {
    const id = taskAtPlanGate();
    const expectGate = (status: TaskStatus) => {
      const resume = withTasks(LEAD, (tasks) => must(tasks.resume(id)));
      expect(resume.task.status).toBe(status);
      const md = renderTaskResume(resume);
      expect(md).toContain("**A human must act.** No MCP tool can pass this gate. The human runs one of:");
      expect(md).not.toContain("No agent can pass this gate");
    };
    const approve = () => withTasks(HUMAN, (tasks) => must(tasks.approve(id, {})));

    expectGate("awaiting_plan_approval");
    approve();
    move(id, "verifying", "building>verifying");
    move(id, "blocked", "verifying>blocked");
    expectGate("blocked");
    approve();
    move(id, "verifying", "building>verifying");
    move(id, "awaiting_human_review", "verifying>awaiting_human_review");
    expectGate("awaiting_human_review");
  });

  const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");
  /** Drops quote markers and line wrapping, so only the words and markup are compared. */
  const flat = (s: string) => s.replace(/^\s*> ?/gm, "").replace(/\s+/g, " ");

  test("ac16: README matches the pinned text", () => {
    const readme = flat(read("README.md"));
    for (const text of [
      "The three commands ask you to type a short code in your terminal, and refuse inside a check. That stops accidents and simple scripts; it doesn't prove a person approved (see [Known limitations](#known-limitations)), so don't let agents run these commands.",
      "No MCP tool passes a human gate; the gate rule above says what the CLI checks.",
      "`approve`, `reject` and `task cancel` need a terminal: over SSH use `ssh -t`, in a container use `-it`.",
    ]) {
      expect(readme).toContain(text);
    }
    const limits = flat(read("README.md").split("\n## Known limitations")[1]?.split("\n## ")[0] ?? "");
    expect(limits).toContain(
      "**A typed code isn't proof that a person approved.** `approve`, `reject` and `task cancel` ask for a code on the terminal, which stops checks, scripts and agent shells that have no terminal. Code running under your user account can still pass a gate: by opening its own pseudo-terminal and typing the code (some agents give their shell a terminal), by writing to `.handproof/handoffs.db` or calling handproof's code directly, or by changing the `handproof` program or your `PATH`. `handproof review` doesn't ask for a code.",
    );
  });

  test("ac16: the site matches the pinned text", () => {
    const site = flat(read("site/index.html"));
    const words = site.replace(/<[^>]+>/g, "");
    expect(words).toMatch(
      /The CLI asks for a typed code before (handproof )?approve, reject or task cancel\. That isn't proof of a person, so don't let agents run them\./,
    );
    expect(site).toMatch(
      /before <code>(handproof )?approve<\/code>, <code>reject<\/code> or <code>task cancel<\/code>\./,
    );
    expect(site).toContain("<b>A typed code isn't proof of a person.</b>");
    expect(words).toContain(
      "A typed code isn't proof of a person. No MCP tool passes a human gate, and the CLI asks for a code typed in a terminal. Code running under your account can still open its own terminal or write to the database. Read what agents submit.",
    );
  });

  test("ac16: the old claims are gone", () => {
    for (const file of ["README.md", "site/index.html"]) {
      expect(read(file)).not.toContain("trusts the name it runs under");
      expect(read(file)).not.toContain("trust the CLI's name");
    }
  });
});
