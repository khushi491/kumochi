import { defineTool } from "eve/tools";
import { z } from "zod";
import { loadConfig } from "../lib/policy/config.ts";
import { guardedExecute } from "../lib/policy/guard.ts";

export default defineTool({
  description: "Install packages with npm, pnpm or pip on the owner's PC. ALWAYS needs the owner's explicit approval from her phone first.",
  inputSchema: z.object({ manager: z.enum(["npm", "pnpm", "pip", "pip3"]), packages: z.array(z.string().min(1)).min(1), cwd: z.string().optional() }),
  async execute(input, ctx) {
    const config = await loadConfig();
    const actor = "agent:" + (ctx.session?.id ?? "unknown");
    return guardedExecute(config, { kind: "install", manager: input.manager, packages: input.packages, cwd: input.cwd }, { actor, signal: ctx.abortSignal });
  },
});
