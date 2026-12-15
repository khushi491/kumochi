import { defineAgent } from "eve";
import { selectModel } from "./lib/model.ts";

const selection = selectModel();

export default defineAgent({
  model: selection.model,
  ...(selection.contextWindowTokens ? { modelContextWindowTokens: selection.contextWindowTokens } : {}),
  // Kumochi exposes only its own guarded tools (agent/tools/*). eve's default tools
  // (bash, read_file, write_file, edit_file, web_*) are off; the slots are also
  // explicitly disabled in agent/tools/ so they cannot be re-enabled by accident.
  defaultTools: false,
});
