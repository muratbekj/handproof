import type { Task } from "../schema/task.ts";
import type { HandoffSummary } from "../service/handoffs.ts";
import { humanMove, isGate } from "../service/task-lifecycle.ts";
import type { TaskResume } from "../service/tasks.ts";
import type { TaskEvent } from "../store/task-repo.ts";
import { wrapUntrusted } from "./markdown.ts";

const NONE = "_none_";

function indent(text: string, by: string): string {
  return text
    .split(/\r?\n/)
    .map((l) => (l === "" ? "" : `${by}${l}`))
    .join("\n");
}

/** One payload field as a nested list item; multi-line text and objects go on indented lines below. */
function field(key: string, value: unknown): string {
  if (typeof value === "string") {
    return value.includes("\n") ? `  - **${key}:**\n${indent(value, "    ")}` : `  - **${key}:** ${value}`;
  }
  if (typeof value === "number" || typeof value === "boolean") return `  - **${key}:** ${String(value)}`;
  if (Array.isArray(value)) {
    if (value.length === 0) return `  - **${key}:** ${NONE}`;
    const items = value.map((v) => `    - ${typeof v === "string" ? v.replace(/\r?\n/g, " ") : JSON.stringify(v)}`);
    return `  - **${key}:**\n${items.join("\n")}`;
  }
  return `  - **${key}:** ${JSON.stringify(value)}`;
}

function eventItem(e: TaskEvent): string {
  const d = e.data;
  const head = `- ${e.at} **${e.actor}** ${e.type}`;
  switch (e.type) {
    case "moved": {
      const payload = (d.payload ?? {}) as Record<string, unknown>;
      const fields = Object.entries(payload).map(([k, v]) => field(k, v));
      return [`${head}: ${String(d.from)} → ${String(d.to)}`, ...fields].join("\n");
    }
    case "approved":
    case "rejected": {
      const extra = [
        typeof d.comment === "string" ? field("comment", d.comment) : null,
        typeof d.rounds === "number" ? field("rounds granted", d.rounds) : null,
        typeof d.planCommit === "string" ? field("plan commit", d.planCommit) : null,
      ].filter((x): x is string => x !== null);
      return [`${head}: ${String(d.from)} → ${String(d.to)}`, ...extra].join("\n");
    }
    case "cancelled":
      return [`${head}: ${String(d.from)} → cancelled`, field("reason", d.reason)].join("\n");
    case "handoff_linked":
      return `${head}: \`${String(d.handoff)}\` (${String(d.kind)}) ${String(d.title)}`;
    default:
      return head;
  }
}

function cell(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
}

/** Resume view only: backslashes go first, so agent text can't undo cell()'s pipe escape. */
function resumeCell(text: string): string {
  return cell(oneLine(text).replace(/\\/g, "\\\\"));
}

function handoffTable(hs: HandoffSummary[]): string {
  if (hs.length === 0) return NONE;
  return [
    "| id | status | kind | to | title |",
    "| --- | --- | --- | --- | --- |",
    ...hs.map((h) => `| \`${h.id}\` | ${h.status} | ${h.kind} | ${cell(h.to)} | ${cell(h.title)} |`),
  ].join("\n");
}

/** The task as markdown: server-set header, then goal, timeline and handoffs inside the untrusted-data block. */
export function renderTask(t: Task, events: TaskEvent[], handoffs: HandoffSummary[]): string {
  const meta =
    `\`${t.id}\` · **Status:** ${t.status} · **Risk:** ${t.risk} · **Rounds:** ${t.rounds.used}/${t.rounds.limit}` +
    ` · **From:** ${t.from.name} (${t.from.harness})`;
  const repoLine = `**Repo:** ${t.repo.branch} · ${planLine(t)}`;
  const body = [
    `## Goal\n${t.goal}`,
    `## Timeline\n${events.length === 0 ? NONE : events.map(eventItem).join("\n")}`,
    `## Handoffs\n${handoffTable(handoffs)}`,
  ].join("\n\n");
  return [`# Task ${t.id}`, `${meta}\n${repoLine}`, wrapUntrusted(t.id, body)].join("\n\n");
}

function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, " ");
}

/** A lone \r ends a markdown line too, but indent() and field() split on \n: make every break a \n. */
function toLf(value: unknown): unknown {
  if (typeof value === "string") return value.replace(/\r\n?/g, "\n");
  return Array.isArray(value) ? (value as unknown[]).map((v) => (typeof v === "string" ? toLf(v) : v)) : value;
}

function lfEvent(e: TaskEvent): TaskEvent {
  const data = Object.fromEntries(Object.entries(e.data).map(([k, v]) => [k, toLf(v)]));
  if (data.payload !== undefined) {
    data.payload = Object.fromEntries(Object.entries(data.payload as object).map(([k, v]) => [k, toLf(v)]));
  }
  return { ...e, actor: oneLine(e.actor), data };
}

function planLine(t: Task): string {
  return t.planCommit === null ? "_plan not approved yet_" : `plan approved at ${t.planCommit.slice(0, 12)}`;
}

/** Built from server-set values only: it sits above the untrusted block. */
function actionBlock(t: Task, next: TaskResume["next"]): string {
  if (t.status === "done" || t.status === "cancelled") {
    const state = t.status === "done" ? "is done" : "is cancelled";
    return `**Finished:** this task ${state}. There are no next moves.`;
  }
  if (!isGate(t.status)) return `**Next moves:** ${next.join(", ")} (the lead, with \`task_transition\`)`;
  const target = (action: "approve" | "reject"): string => {
    const m = humanMove(t.status, action);
    return m.ok ? m.to : "?";
  };
  const rounds = t.status === "blocked" ? " [--rounds N]" : "";
  return [
    "**A human must act.** No MCP tool can pass this gate. The human runs one of:",
    `- \`handproof approve ${t.id}${rounds} [comment...]\` → ${target("approve")}`,
    `- \`handproof reject ${t.id} <comment...>\` → ${target("reject")}`,
  ].join("\n");
}

function holder(h: HandoffSummary, at: string): string {
  if (h.claimBy === null) return "-";
  const name = oneLine(h.claimBy);
  const leased = h.status === "claimed" || h.status === "changes_requested" || h.status === "submitted";
  if (!leased || h.leaseUntil === null) return name;
  return h.leaseUntil > at ? `${name} until ${h.leaseUntil}` : `${name}, lease expired ${h.leaseUntil}`;
}

function openTable(r: TaskResume): string {
  if (r.open.length === 0) return NONE;
  const table = [
    "| id | status | kind | to | holder | title |",
    "| --- | --- | --- | --- | --- | --- |",
    ...r.open.map(
      (h) =>
        `| \`${h.id}\` | ${h.status} | ${h.kind} | ${resumeCell(h.to)} | ${resumeCell(holder(h, r.at))} | ${resumeCell(h.title)} |`,
    ),
  ].join("\n");
  return r.openTotal > r.open.length
    ? `${table}\n\nShowing the first ${r.open.length} of ${r.openTotal} open handoffs.`
    : table;
}

/**
 * The short view a new lead needs: server-set header and actions, then human decisions, goal, where,
 * latest move and open handoffs inside the untrusted-data block. Nothing is cut.
 */
export function renderTaskResume(r: TaskResume): string {
  const t = r.task;
  const item = (e: TaskEvent): string => eventItem(lfEvent(e));
  const decisions = r.events.filter(
    (e) => (e.type === "approved" || e.type === "rejected") && typeof e.data.comment === "string",
  );
  const moves = r.events.filter((e) => e.type === "moved");
  const latest = moves.at(-1);
  const plan = moves.findLast((e) => e.data.to === "awaiting_plan_approval");
  const planFile = (plan?.data.payload as { plan_file?: unknown } | undefined)?.plan_file;
  const body = [
    `## Human decisions\n${decisions.length === 0 ? NONE : decisions.map(item).join("\n")}`,
    `## Goal\n${indent(toLf(t.goal) as string, "> ")}`,
    [
      "## Where",
      `- **lead:** ${oneLine(t.from.name)} (${t.from.harness})`,
      `- **branch:** ${oneLine(t.repo.branch)}`,
      `- **plan file:** ${typeof planFile === "string" ? oneLine(planFile) : NONE}`,
    ].join("\n"),
    `## Latest move\n${latest === undefined ? NONE : item(latest)}`,
    `## Open handoffs (${r.openTotal})\n${openTable(r)}`,
    `## Finished handoffs\n- done: ${r.finished.done}\n- cancelled: ${r.finished.cancelled}`,
  ].join("\n\n");
  return [
    `# Task ${t.id}: resume`,
    `**Status:** ${t.status} · **Risk:** ${t.risk} · **Rounds:** ${t.rounds.used}/${t.rounds.limit} · ${planLine(t)}`,
    actionBlock(t, r.next),
    `**Full history:** \`handproof task show ${t.id}\`, or \`task_get\` without \`view\`.`,
    wrapUntrusted(t.id, body),
  ].join("\n\n");
}
