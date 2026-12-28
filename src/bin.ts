#!/usr/bin/env bun
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { type RepoPaths, isHuman, loadConfig, resolveAgent, resolveRepo, resolveToolProfile, runInit } from "./config.ts";
import { type Confirm, confirmOnTerminal } from "./confirm.ts";
import { renderBrief } from "./render/markdown.ts";
import { renderTask, renderTaskResume } from "./render/task.ts";
import { TaskStatus } from "./schema/task.ts";
import type { HumanAction } from "./service/task-lifecycle.ts";
import type { TaskService, TaskSummary } from "./service/tasks.ts";
import { type AgentRef, Status } from "./schema/handoff.ts";
import type { HandoffAdmin, HandoffService, HandoffSummary, ServiceError } from "./service/handoffs.ts";
import { DEFAULT_PRUNE_DAYS, formatPruneReport, parseOlderThan } from "./service/prune.ts";
import { collectStats, formatStats } from "./service/stats.ts";
import { parseTimeout, waitForStatus } from "./service/wait.ts";
import { isHandoffsError } from "./errors.ts";
import { createServer } from "./server.ts";
import { toolListChars } from "./tools/size.ts";
import { openService } from "./service/open.ts";
import { killActiveChecks } from "./verify/command.ts";
import { VERSION } from "./version.ts";

const USAGE = `usage: handproof <command>

commands:
  init     create .handproof/config.json and add runtime files to .gitignore
  serve    run the MCP server over stdio
  ls       list handoffs (default: not done or cancelled)
             --all                 include done and cancelled
             --status <s>[,<s>]    only these statuses
  show <id>  print the markdown brief for one handoff
  review <id> accept|reject [reason...]
             accept a verified handoff (done) or reject it (reopened); reject needs a reason
  prune    delete check logs (.handproof/runs/) of done or cancelled handoffs
             --older-than <N>d     only handoffs finished at least N days ago (default 30d)
             --dry-run             list what would be deleted; delete nothing
  stats [<id>]  approximate size of what the tools return per handoff (reads a copy of the database)
             --json                machine-readable output
  task ls  list tasks (default: not done or cancelled)
             --all                 include done and cancelled
             --status <s>[,<s>]    only these statuses
  task show <id> [--resume]  print one task as markdown (timeline, payloads, linked handoffs)
             --resume              only what a new lead needs: state, next moves, decisions, open handoffs
  task cancel <id> <reason...>
             cancel a task (human only)
             asks you to type a code in the terminal
  approve <id> [--rounds N] [comment...]
             pass a task's human gate: plan approval (building), final review (done),
             or blocked (building, with N more fix rounds; default 3)
             asks you to type a code in the terminal
  reject <id> <comment...>
             send a task back from its gate: plan (planning), final review (building),
             or blocked (planning)
             asks you to type a code in the terminal
  wait <id> [<id>...]
             block until a handoff's status changes, then print "<id> <status>"
             --until <s>[,<s>]     wait until a status is one of these instead
             --timeout <N>s|m|h    give up after this long (exit 124)

options:
  -h, --help     show this help
  -v, --version  print the version
`;

function printError(err: unknown): void {
  const text = isHandoffsError(err)
    ? `${err.code}: ${err.message}`
    : err instanceof Error
      ? (err.stack ?? err.message)
      : String(err);
  process.stderr.write(`handproof: ${text}\n`);
}

function cmdInit(env: NodeJS.ProcessEnv, cwd: string): number {
  const paths = resolveRepo({ cwd, env });
  const res = runInit(paths);
  for (const f of res.created) process.stdout.write(`created  ${f}\n`);
  for (const f of res.updated) process.stdout.write(`updated  ${f}\n`);
  for (const f of res.skipped) process.stdout.write(`exists   ${f}\n`);
  return 0;
}

async function cmdServe(env: NodeJS.ProcessEnv, cwd: string): Promise<number> {
  // First: an unknown profile fails before the repo, config or database are touched.
  const tools = resolveToolProfile(env);
  const paths = resolveRepo({ cwd, env });
  const config = loadConfig(paths);
  const agent = resolveAgent(env);
  const opened = openService({ paths, config, agent });
  if (env.HANDPROOF_LOG_SIZES === "1") {
    // stderr only: stdout carries the JSON-RPC stream. A failed probe must not stop serving.
    try {
      const probe = createServer({ paths, config, agent, service: opened.service, tasks: opened.tasks, tools });
      const chars = await toolListChars(probe);
      process.stderr.write(`handproof: tool list is ${chars} characters (about ${Math.ceil(chars / 4)} tokens at chars/4)\n`);
    } catch (err) {
      process.stderr.write(`handproof: could not measure tool list: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
  serveStdio(() => createServer({ paths, config, agent, service: opened.service, tasks: opened.tasks, tools }), {
    onerror: (err) => {
      console.error(`handproof: ${err.message}`);
    },
  });
  // One shutdown for every way the server can be told to stop. It kills the running check groups and
  // exits at once, without awaiting an in-flight submit (that would start the next check after the first
  // died). The committed 'submitted' event with a dead pid is what the next tick turns into
  // verification_interrupted. serveStdio's own data listener keeps stdin flowing so 'end' can fire.
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    killActiveChecks();
    try {
      opened.close();
    } catch {
      // exiting anyway
    }
    process.exit(0);
  };
  process.on("exit", killActiveChecks);
  process.stdin.once("end", shutdown);
  process.stdin.once("close", shutdown);
  for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.once(sig, shutdown);
  await new Promise<void>(() => undefined);
  return 0;
}

/** The CLI counts as a human (decision 4): default identity human-cli. */
function cliAgent(env: NodeJS.ProcessEnv): AgentRef {
  const name = env.HANDPROOF_AGENT?.trim();
  return resolveAgent(name === undefined || name === "" ? { ...env, HANDPROOF_AGENT: "human-cli" } : env);
}

function withService<T>(
  env: NodeJS.ProcessEnv,
  cwd: string,
  fn: (service: HandoffService & HandoffAdmin, paths: RepoPaths) => T,
): T {
  const paths = resolveRepo({ cwd, env });
  const opened = openService({ paths, config: loadConfig(paths), agent: cliAgent(env) });
  try {
    return fn(opened.service, paths);
  } finally {
    opened.close();
  }
}

function serviceFailure(err: ServiceError): number {
  console.error(`handproof: ${err.error}: ${err.message}`);
  return 1;
}

const ALL_STATUSES = Status.options;
const LS_COLUMNS = ["ID", "STATUS", "KIND", "PRIORITY", "TO", "TITLE"] as const;

function formatTable(rows: HandoffSummary[]): string {
  const cells = rows.map((h) => [h.id, h.status, h.kind, h.priority, h.to, h.title.replace(/\r?\n/g, " ")]);
  const all = [[...LS_COLUMNS], ...cells];
  const widths = LS_COLUMNS.map((_, i) => Math.max(...all.map((r) => (r[i] ?? "").length)));
  return all
    .map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i] ?? 0))).join("  "))
    .join("\n");
}

/** null = bad arguments (usage error). */
function parseLsArgs(args: string[]): { status?: Status[] } | { error: string } | null {
  let status: Status[] | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--all") {
      status = [...ALL_STATUSES];
    } else if (a === "--status") {
      const v = args[++i];
      if (v === undefined) return null;
      const parts = v.split(",").map((p) => p.trim()).filter((p) => p !== "");
      const bad = parts.filter((p) => !Status.safeParse(p).success);
      if (parts.length === 0 || bad.length > 0) {
        return { error: `unknown status '${bad.join(",") || v}'; use one of: ${ALL_STATUSES.join(", ")}` };
      }
      status = parts as Status[];
    } else {
      return null;
    }
  }
  return status === undefined ? {} : { status };
}

function cmdLs(args: string[], env: NodeJS.ProcessEnv, cwd: string): number | null {
  const parsed = parseLsArgs(args);
  if (parsed === null) return null;
  if ("error" in parsed) {
    console.error(`handproof: validation_failed: ${parsed.error}`);
    return 1;
  }
  return withService(env, cwd, (service) => {
    const r = service.list({ ...parsed, limit: 200 });
    if (!r.ok) return serviceFailure(r.error);
    process.stdout.write(r.value.length === 0 ? "no handoffs\n" : `${formatTable(r.value)}\n`);
    return 0;
  });
}

function cmdShow(id: string, env: NodeJS.ProcessEnv, cwd: string): number {
  return withService(env, cwd, (service) => {
    const r = service.get(id);
    if (!r.ok) return serviceFailure(r.error);
    process.stdout.write(`${renderBrief(r.value.handoff, r.value.events)}\n`);
    return 0;
  });
}

function cmdReview(args: string[], env: NodeJS.ProcessEnv, cwd: string): number | null {
  const [id, decision, ...words] = args;
  if (id === undefined || (decision !== "accept" && decision !== "reject")) return null;
  const reason = words.length === 0 ? undefined : words.join(" ");
  return withService(env, cwd, (service) => {
    const r = service.review(id, decision, reason);
    if (!r.ok) return serviceFailure(r.error);
    process.stdout.write(`${r.value.id} ${r.value.status}\n`);
    return 0;
  });
}

/** Bad arguments: message plus usage on stderr, exit 2. */
function usageError(message: string): number {
  console.error(`handproof: ${message}`);
  process.stderr.write(USAGE);
  return 2;
}

function cmdPrune(args: string[], env: NodeJS.ProcessEnv, cwd: string): number {
  let olderThanDays = DEFAULT_PRUNE_DAYS;
  let dryRun = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--dry-run") {
      dryRun = true;
    } else if (a === "--older-than") {
      const v = args[++i];
      const days = v === undefined ? null : parseOlderThan(v);
      if (days === null) return usageError(`--older-than needs whole days like 30d, got '${v ?? ""}'`);
      olderThanDays = days;
    } else {
      return usageError(`unknown argument for prune: ${a ?? ""}`);
    }
  }
  return withService(env, cwd, (service) => {
    const r = service.prune({ olderThanDays, dryRun });
    if (!r.ok) return serviceFailure(r.error);
    process.stdout.write(`${formatPruneReport(r.value).join("\n")}\n`);
    return 0;
  });
}

function cmdStats(args: string[], env: NodeJS.ProcessEnv, cwd: string): number {
  let json = false;
  const ids: string[] = [];
  for (const a of args) {
    if (a === "--json") json = true;
    else if (a.startsWith("-") || a === "") return usageError(`unknown argument for stats: ${a}`);
    else ids.push(a);
  }
  if (ids.length > 1) return usageError("stats takes at most one handoff id");
  const paths = resolveRepo({ cwd, env });
  const report = collectStats(paths, {
    ...(ids[0] !== undefined ? { id: ids[0] } : {}),
    leaseMinutes: loadConfig(paths).leaseMinutes,
  });
  process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : `${formatStats(report)}\n`);
  return 0;
}

function withTasks<T>(env: NodeJS.ProcessEnv, cwd: string, fn: (tasks: TaskService) => T): T {
  const paths = resolveRepo({ cwd, env });
  const opened = openService({ paths, config: loadConfig(paths), agent: cliAgent(env) });
  try {
    return fn(opened.tasks);
  } finally {
    opened.close();
  }
}

const TASK_COLUMNS = ["ID", "STATUS", "RISK", "ROUNDS", "GOAL"] as const;

function formatTaskTable(rows: TaskSummary[]): string {
  const cells = rows.map((t) => [t.id, t.status, t.risk, `${t.rounds.used}/${t.rounds.limit}`, t.goal.replace(/\r?\n/g, " ")]);
  const all = [[...TASK_COLUMNS], ...cells];
  const widths = TASK_COLUMNS.map((_, i) => Math.max(...all.map((r) => (r[i] ?? "").length)));
  return all.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i] ?? 0))).join("  ")).join("\n");
}

/** handproof task ls|show|cancel; null = bad arguments. */
function cmdTask(args: string[], env: NodeJS.ProcessEnv, cwd: string, confirm: Confirm): number | null {
  const [sub, ...rest] = args;
  if (sub === "ls") {
    let status: TaskStatus[] | undefined;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--all") {
        status = [...TaskStatus.options];
      } else if (a === "--status") {
        const v = rest[++i];
        if (v === undefined) return null;
        const parts = v.split(",").map((x) => x.trim()).filter((x) => x !== "");
        const bad = parts.filter((x) => !TaskStatus.safeParse(x).success);
        if (parts.length === 0 || bad.length > 0) {
          console.error(`handproof: validation_failed: unknown status '${bad.join(",") || v}'; use one of: ${TaskStatus.options.join(", ")}`);
          return 1;
        }
        status = parts as TaskStatus[];
      } else {
        return null;
      }
    }
    return withTasks(env, cwd, (tasks) => {
      const r = tasks.list({ ...(status !== undefined ? { status } : {}), limit: 200 });
      if (!r.ok) return serviceFailure(r.error);
      process.stdout.write(r.value.length === 0 ? "no tasks\n" : `${formatTaskTable(r.value)}\n`);
      return 0;
    });
  }
  if (sub === "show") {
    const flag = rest.indexOf("--resume");
    const [id, ...extra] = flag === -1 ? rest : rest.toSpliced(flag, 1);
    if (id === undefined || extra.length > 0) return null;
    return withTasks(env, cwd, (tasks) => {
      if (flag !== -1) {
        const v = tasks.resume(id);
        if (!v.ok) return serviceFailure(v.error);
        process.stdout.write(`${renderTaskResume(v.value)}\n`);
        return 0;
      }
      const r = tasks.get(id);
      if (!r.ok) return serviceFailure(r.error);
      process.stdout.write(`${renderTask(r.value.task, r.value.events, r.value.handoffs)}\n`);
      return 0;
    });
  }
  if (sub === "cancel") {
    const [id, ...words] = rest;
    if (id === undefined || words.length === 0) return null;
    return taskDecision(env, cwd, confirm, "cancel", id, (tasks) => tasks.cancel(id, { reason: words.join(" ") }));
  }
  return null;
}

/**
 * The human gate: refused inside a check, and a human name must type a code on the terminal first. Any other
 * name goes straight to the service, which answers not_permitted.
 */
function taskDecision(
  env: NodeJS.ProcessEnv,
  cwd: string,
  confirm: Confirm,
  action: HumanAction,
  id: string,
  fn: (tasks: TaskService) => ReturnType<TaskService["approve"]>,
): number {
  const command = action === "cancel" ? "task cancel" : action;
  const refuse = (why: string): number => {
    console.error(`handproof: ${why}`);
    return 1;
  };
  if (env.HANDPROOF_CHECK) return refuse(`${command} is refused inside a check. A person must run it in a terminal.`);
  return withTasks(env, cwd, (tasks) => {
    const before = tasks.get(id);
    if (!before.ok) return serviceFailure(before.error);
    if (isHuman(cliAgent(env))) {
      const { status, updatedAt } = before.value.task;
      const answer = confirm(action, id, status);
      if (answer === "no_terminal") {
        return refuse(`${command} needs a person at a terminal. Run it yourself in a terminal window (over SSH: ssh -t).`);
      }
      if (answer !== "confirmed") return refuse("the code did not match. Nothing was changed.");
      const after = tasks.get(id);
      if (!after.ok) return serviceFailure(after.error);
      if (after.value.task.updatedAt !== updatedAt) {
        return refuse("the task changed while you were confirming. Nothing was changed. Look at it again, then rerun.");
      }
    }
    const r = fn(tasks);
    if (!r.ok) return serviceFailure(r.error);
    process.stdout.write(`${r.value.id} ${r.value.status}\n`);
    return 0;
  });
}

/** handproof approve <id> [--rounds N] [comment...]; null = bad arguments. */
function cmdApprove(args: string[], env: NodeJS.ProcessEnv, cwd: string, confirm: Confirm): number | null {
  const [id, ...rest] = args;
  if (id === undefined || id.startsWith("-")) return null;
  let rounds: number | undefined;
  const words: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] ?? "";
    if (a === "--rounds") {
      const v = rest[++i] ?? "";
      if (!/^\d+$/.test(v)) return usageError(`--rounds needs a whole number from 1 to 10, got '${v}'`);
      rounds = Number(v);
    } else {
      words.push(a);
    }
  }
  const comment = words.join(" ").trim();
  return taskDecision(env, cwd, confirm, "approve", id, (tasks) =>
    tasks.approve(id, { ...(comment !== "" ? { comment } : {}), ...(rounds !== undefined ? { rounds } : {}) }),
  );
}

/** handproof reject <id> <comment...>; null = bad arguments. */
function cmdReject(args: string[], env: NodeJS.ProcessEnv, cwd: string, confirm: Confirm): number | null {
  const [id, ...words] = args;
  if (id === undefined || words.join(" ").trim() === "") return null;
  return taskDecision(env, cwd, confirm, "reject", id, (tasks) => tasks.reject(id, { comment: words.join(" ") }));
}

class Interrupted extends Error {}

/** Real sleep that rejects with Interrupted once `signal` aborts. */
function abortableSleep(signal: AbortSignal): (ms: number) => Promise<void> {
  return (ms) =>
    new Promise<void>((resolveSleep, rejectSleep) => {
      if (signal.aborted) {
        rejectSleep(new Interrupted());
        return;
      }
      const onAbort = (): void => {
        clearTimeout(timer);
        rejectSleep(new Interrupted());
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolveSleep();
      }, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    });
}

async function cmdWait(args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<number> {
  const ids: string[] = [];
  let until: Status[] | undefined;
  let timeoutMs: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--until") {
      const v = args[++i];
      const parts = (v ?? "").split(",").map((p) => p.trim()).filter((p) => p !== "");
      const bad = parts.filter((p) => !Status.safeParse(p).success);
      if (parts.length === 0 || bad.length > 0) {
        return usageError(`unknown status '${bad.join(",") || (v ?? "")}' for --until; use: ${ALL_STATUSES.join(", ")}`);
      }
      until = parts as Status[];
    } else if (a === "--timeout") {
      const v = args[++i];
      const ms = v === undefined ? null : parseTimeout(v);
      if (ms === null) return usageError(`--timeout needs <N>s, <N>m or <N>h with N >= 1, got '${v ?? ""}'`);
      timeoutMs = ms;
    } else if (a.startsWith("-") || a === "") {
      return usageError(`unknown argument for wait: ${a}`);
    } else {
      ids.push(a);
    }
  }
  if (ids.length === 0) return usageError("wait needs at least one handoff id");

  const paths = resolveRepo({ cwd, env });
  const opened = openService({ paths, config: loadConfig(paths), agent: cliAgent(env) });
  const abort = new AbortController();
  const onSignal = (): void => {
    abort.abort();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const hits = await waitForStatus(
      ids,
      { ...(until !== undefined ? { until } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) },
      { service: opened.service, sleep: abortableSleep(abort.signal), now: () => new Date() },
    );
    const timedOut = hits.some((h) => h.timedOut === true);
    process.stdout.write(hits.map((h) => `${h.id} ${h.status}${h.timedOut === true ? " (timeout)" : ""}\n`).join(""));
    return timedOut ? 124 : 0;
  } catch (err) {
    if (err instanceof Interrupted || abort.signal.aborted) return 130;
    printError(err);
    return 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    opened.close();
  }
}

/** CLI entry. Returns the process exit code; never calls process.exit itself, except `serve`, whose shutdown (signal or stdin end) kills the running checks and exits. */
export async function main(
  argv: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  confirm: Confirm = confirmOnTerminal,
): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case "init":
        if (rest.length > 0) break;
        return cmdInit(env, cwd);
      case "serve":
        if (rest.length > 0) break;
        return await cmdServe(env, cwd);
      case "ls": {
        const code = cmdLs(rest, env, cwd);
        if (code === null) break;
        return code;
      }
      case "review": {
        const code = cmdReview(rest, env, cwd);
        if (code === null) break;
        return code;
      }
      case "stats":
        return cmdStats(rest, env, cwd);
      case "prune":
        return cmdPrune(rest, env, cwd);
      case "task": {
        const code = cmdTask(rest, env, cwd, confirm);
        if (code === null) break;
        return code;
      }
      case "approve": {
        const code = cmdApprove(rest, env, cwd, confirm);
        if (code === null) break;
        return code;
      }
      case "reject": {
        const code = cmdReject(rest, env, cwd, confirm);
        if (code === null) break;
        return code;
      }
      case "wait":
        return await cmdWait(rest, env, cwd);
      case "show":
        if (rest.length !== 1 || rest[0] === undefined) break;
        return cmdShow(rest[0], env, cwd);
      case "-h":
      case "--help":
      case "help":
        process.stdout.write(USAGE);
        return 0;
      case "-v":
      case "--version":
        process.stdout.write(`${VERSION}\n`);
        return 0;
      default:
        break;
    }
  } catch (err) {
    printError(err);
    return 1;
  }
  if (cmd !== undefined) console.error(`handproof: unknown command or arguments: ${argv.join(" ")}`);
  process.stderr.write(USAGE);
  return 2;
}

if (import.meta.main) {
  // exitCode (not exit) so pending stdout writes flush before the process ends.
  process.exitCode = await main(process.argv.slice(2), process.env, process.cwd());
}
