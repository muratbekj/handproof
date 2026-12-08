import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { type HandoffService, SubmitInputSchema } from "../service/handoffs.ts";
import { HandoffId, looseInput, parseArgs } from "./input.ts";
import { submitPayload } from "./payloads.ts";
import { fromResult, safelyAsync, toolErr } from "./result.ts";

const Detail = z
  .enum(["summary", "full"])
  .optional()
  .describe('"summary" (default: passed checks without output, failed checks with the last 1500 characters) or "full"');

const SubmitArgs = SubmitInputSchema.extend({ id: HandoffId, detail: Detail });

export function registerSubmit(server: McpServer, service: HandoffService): void {
  server.registerTool(
    "handoff_submit",
    {
      description:
        "Submit your work on a handoff you hold. This runs the configured checks and a scope diff against the repo " +
        "and may take minutes; the handoff ends verified or changes_requested with the verification details. " +
        "Passed checks come back without output and failed checks with their last 1500 characters (the full log path is in logPath); " +
        'pass detail: "full" for every tail untrimmed.',
      inputSchema: looseInput(SubmitArgs),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (raw) =>
      safelyAsync("handoff_submit", async () => {
        const args = parseArgs(SubmitArgs, raw);
        if (!args.ok) return toolErr(args.error);
        const { id, detail, ...input } = args.value;
        return fromResult(await service.submit(id, input), (v) => submitPayload(v.handoff, v.verification, detail));
      }),
  );
}
