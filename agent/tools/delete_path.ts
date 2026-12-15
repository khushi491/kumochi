import { defineTool } from "eve/tools";
import { z } from "zod";
import { loadConfig } from "../lib/policy/config.ts";
import { guardedExecute } from "../lib/policy/guard.ts";

export default defineTool({
  description: "Delete a file or directory (recursively). Relative paths are relative to Kumochi's workspace folder. Deleting outside the workspace needs the owner's approval from her phone.",
  inputSchema: z.object({ path: z.string().min(1) }),
  async execute(input, ctx) {
    const config = await loadConfig();
    const actor = "agent:" + (ctx.session?.id ?? "unknown");
    return guardedExecute(config, { kind: "delete", path: input.path }, { actor, signal: ctx.abortSignal });
  },
});
