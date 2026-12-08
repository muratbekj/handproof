import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { Kind, Status } from "../schema/handoff.ts";
import type { HandoffService } from "../service/handoffs.ts";
import { looseInput, parseArgs } from "./input.ts";
import { fromResult, safely, toolErr } from "./result.ts";

const ListArgs = z.object({
  status: z.array(Status).optional().describe("Default: all but done and cancelled"),
  kind: Kind.optional(),
  to: z.string().optional().describe('Recipient agent name or "any"'),
  mine: z.boolean().optional().describe("Created or held by you"),
  task: z.string().optional().describe("Linked task id (t_…)"),
  limit: z.number().int().min(1).max(200).optional().describe("Max results (default 50)"),
  offset: z.number().int().min(0).optional().describe("Rows to skip (default 0)"),
  detail: z.enum(["brief", "full"]).optional().describe('"brief" (default: id, title, status, to, claimBy) or "full"'),
});

export function registerList(server: McpServer, service: HandoffService): void {
  server.registerTool(
    "handoff_list",
    {
      description:
        "List handoffs oldest first as { handoffs, total }, filtered by status, kind, recipient, task or your involvement.",
      inputSchema: looseInput(ListArgs),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (raw) =>
      safely("handoff_list", () => {
        const args = parseArgs(ListArgs, raw);
        if (!args.ok) return toolErr(args.error);
        const { detail, ...filter } = args.value;
        return fromResult(service.listPage(filter), ({ handoffs, total }) => ({
          handoffs:
            detail === "full" ? handoffs : handoffs.map((h) => ({ id: h.id, title: h.title, status: h.status, to: h.to, claimBy: h.claimBy })),
          total,
        }));
      }),
  );
}
