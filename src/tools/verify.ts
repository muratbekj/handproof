import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { HandoffService } from "../service/handoffs.ts";
import { HandoffId, looseInput, parseArgs } from "./input.ts";
import { verifyPayload } from "./payloads.ts";
import { fromResult, safelyAsync, toolErr } from "./result.ts";

const Detail = z
  .enum(["summary", "full"])
  .optional()
  .describe('"summary" (default: passed checks without output, failed checks with the last 1500 characters) or "full"');

const VerifyArgs = z.object({ id: HandoffId, detail: Detail });

export function registerVerify(server: McpServer, service: HandoffService): void {
  server.registerTool(
    "handoff_verify",
    {
      description:
        "Re-run a handoff's checks and scope diff without changing its status (claimant, creator or human); may take minutes. " +
        'detail: "full" returns check output untrimmed.',
      inputSchema: looseInput(VerifyArgs),
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (raw) =>
      safelyAsync("handoff_verify", async () => {
        const args = parseArgs(VerifyArgs, raw);
        if (!args.ok) return toolErr(args.error);
        return fromResult(await service.verify(args.value.id), (v) => verifyPayload(v.verification, args.value.detail));
      }),
  );
}
