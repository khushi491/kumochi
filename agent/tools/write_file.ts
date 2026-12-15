import { defineTool } from "eve/tools";
import { z } from "zod";
import { loadConfig } from "../lib/policy/config.ts";
import { guardedExecute } from "../lib/policy/guard.ts";

export default defineTool({
  description: "Create or overwrite a text file. Relative paths are relative to Kumochi's workspace folder. Writing outside the workspace needs the owner's approval from her phone.",
  inputSchema: z.object({ path: z.string().min(1), content: z.string() }),
  async execute(input, ctx) {
    const config = await loadConfig();
    const actor = "agent:" + (ctx.session?.id ?? "unknown");
    return guardedExecute(config, { kind: "write", path: input.path, content: input.content }, { actor, signal: ctx.abortSignal });
  },
});
