import type { McpServer } from "@modelcontextprotocol/server";
import { HandoffInput } from "../schema/handoff.ts";
import type { HandoffService } from "../service/handoffs.ts";
import { looseInput } from "./input.ts";
import { fromResult, safely } from "./result.ts";

export function registerCreate(server: McpServer, service: HandoffService): void {
  server.registerTool(
    "handoff_create",
    {
      description:
        "Create a structured handoff (goal, context, scope, acceptance criteria) for another agent to claim.",
      inputSchema: looseInput(HandoffInput),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    // The service validates schema and business rules together, so raw args go straight through.
    (raw) =>
      safely("handoff_create", () =>
        fromResult(service.create(raw), (v) => {
          const preexisting = v.handoff.repo.preexisting.length;
          return {
            id: v.handoff.id,
            title: v.handoff.title,
            status: v.handoff.status,
            warnings: v.warnings,
            preexisting,
            ...(preexisting > 0
              ? {
                  note: `${preexisting} uncommitted file(s) already existed; the scope check ignores them unless they are modified after this point`,
                }
              : {}),
          };
        }),
      ),
  );
}
