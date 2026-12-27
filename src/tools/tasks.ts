import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { renderTask, renderTaskResume } from "../render/task.ts";
import { TaskInput, TaskStatus } from "../schema/task.ts";
import { type TaskService, toTaskSummary } from "../service/tasks.ts";
import { looseInput, parseArgs } from "./input.ts";
import { fromResult, safely, toolErr } from "./result.ts";

const Id = z.string().min(1).describe("Task id");

const TransitionArgs = z.object({
  id: Id,
  to: TaskStatus.describe("The state to move to"),
  payload: z.record(z.string(), z.unknown()).describe("The fields this move requires"),
});
const GetArgs = z.object({
  id: Id,
  detail: z
    .enum(["brief", "full"])
    .optional()
    .describe('"brief" (default) or "full"'),
  view: z.enum(["full", "resume"]).optional().describe('"full" (default) or "resume": short, for a new lead'),
});
const ListArgs = z.object({
  status: z.array(TaskStatus).optional().describe("Default: all but done and cancelled"),
  limit: z.number().int().min(1).max(200).optional().describe("Max results (default 50)"),
});

/** task_create, task_transition, task_get, task_list. Approve, reject and cancel are CLI-only on purpose. */
export function registerTaskTools(
  server: McpServer,
  tasks: TaskService,
  include: (name: string) => boolean = () => true,
): void {
  if (include("task_create")) {
    server.registerTool(
      "task_create",
      {
        description: "Create a task, one per goal, tracked from research to done.",
        inputSchema: looseInput(TaskInput),
        annotations: { destructiveHint: false, openWorldHint: false },
      },
      (raw) => safely("task_create", () => fromResult(tasks.create(raw), (t) => ({ task: toTaskSummary(t) }))),
    );
  }

  if (include("task_transition")) {
    server.registerTool(
      "task_transition",
      {
        description:
          "Move a task you created to its next state with the payload that move requires. The fields each move needs are listed in the README (Tasks); " +
          "a payload with missing or extra fields returns validation_failed naming them. " +
          "Gate states move only by a human on the CLI (handproof approve/reject).",
        inputSchema: looseInput(TransitionArgs),
        annotations: { destructiveHint: false, openWorldHint: false },
      },
      (raw) =>
        safely("task_transition", () => {
          const args = parseArgs(TransitionArgs, raw);
          if (!args.ok) return toolErr(args.error);
          return fromResult(tasks.transition(args.value.id, args.value.to, args.value.payload), (v) => ({
            task: toTaskSummary(v.task),
            next: v.next,
            waitingOnHuman: v.waitingOnHuman,
          }));
        }),
    );
  }

  if (include("task_get")) {
    server.registerTool(
      "task_get",
      {
        description:
          'Get one task as { id, status, markdown }: timeline, payloads and linked handoffs. detail: "full" adds the task, events and handoffs.',
        inputSchema: looseInput(GetArgs),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (raw) =>
        safely("task_get", () => {
          const args = parseArgs(GetArgs, raw);
          if (!args.ok) return toolErr(args.error);
          if (args.value.view === "resume") {
            if (args.value.detail === "full") {
              const problem = 'view "resume" has no full detail';
              return toolErr({
                error: "validation_failed",
                message: `invalid input: detail: ${problem}`,
                issues: [{ path: "detail", problem, fix: "drop detail, or drop view" }],
              });
            }
            return fromResult(tasks.resume(args.value.id), (v) => ({
              id: v.task.id,
              status: v.task.status,
              markdown: renderTaskResume(v),
            }));
          }
          return fromResult(tasks.get(args.value.id), (v) => {
            const markdown = renderTask(v.task, v.events, v.handoffs);
            return args.value.detail === "full"
              ? { task: v.task, events: v.events, handoffs: v.handoffs, markdown }
              : { id: v.task.id, status: v.task.status, markdown };
          });
        }),
    );
  }

  if (include("task_list")) {
    server.registerTool(
      "task_list",
      {
        description: "List tasks as summaries, oldest first.",
        inputSchema: looseInput(ListArgs),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (raw) =>
        safely("task_list", () => {
          const args = parseArgs(ListArgs, raw);
          if (!args.ok) return toolErr(args.error);
          return fromResult(tasks.list(args.value), (list) => ({ tasks: list }));
        }),
    );
  }
}
