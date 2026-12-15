import { defineTool } from "eve/tools";
import { z } from "zod";
import { loadConfig } from "../lib/policy/config.ts";
import { guardedExecute } from "../lib/policy/guard.ts";

export default defineTool({
  description: "List files in a directory. Relative paths are relative to Kumochi's workspace folder. Listing outside the workspace needs the owner's approval from her phone.",
  inputSchema: z.object({ path: z.string().default(".").describe("Directory path; relative to the workspace") }),
  async execute(input, ctx) {
    const config = await loadConfig();
    const actor = "agent:" + (ctx.session?.id ?? "unknown");
    return guardedExecute(config, { kind: "list", path: input.path }, { actor, signal: ctx.abortSignal });
  },
});
