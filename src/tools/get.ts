import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { HandoffService } from "../service/handoffs.ts";
import { HandoffId, looseInput, parseArgs } from "./input.ts";
import { getPayload } from "./payloads.ts";
import { fromResult, safely, toolErr } from "./result.ts";

const GetArgs = z.object({
  id: HandoffId,
  detail: z
    .enum(["brief", "full"])
    .optional()
    .describe('"brief" (default) or "full" (adds the full document and every event)'),
});

export function registerGet(server: McpServer, service: HandoffService): void {
  server.registerTool(
    "handoff_get",
    {
      description:
        "Get one handoff as { id, status, markdown }: the markdown brief has everything (goal, decisions, latest verification, timeline). " +
        'Pass detail: "full" for the whole document and every event as well.',
      inputSchema: looseInput(GetArgs),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (raw) =>
      safely("handoff_get", () => {
        const args = parseArgs(GetArgs, raw);
        if (!args.ok) return toolErr(args.error);
        return fromResult(service.get(args.value.id), (v) => getPayload(v.handoff, v.events, args.value.detail));
      }),
  );
}
