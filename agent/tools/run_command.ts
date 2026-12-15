import { defineTool } from "eve/tools";
import { z } from "zod";
import { loadConfig } from "../lib/policy/config.ts";
import { guardedExecute } from "../lib/policy/guard.ts";

export default defineTool({
  description: "Run a shell command on the owner's PC. ALWAYS needs the owner's explicit approval from her phone first; it waits for her decision and is denied if she does not answer in time.",
  inputSchema: z.object({ command: z.string().min(1), cwd: z.string().optional().describe("Working directory; defaults to the workspace") }),
  async execute(input, ctx) {
    const config = await loadConfig();
    const actor = "agent:" + (ctx.session?.id ?? "unknown");
    return guardedExecute(config, { kind: "shell", command: input.command, cwd: input.cwd }, { actor, signal: ctx.abortSignal });
  },
});
