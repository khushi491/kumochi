import { disableTool } from "eve/tools";

// Disabled on purpose: eve's built-in tools act on the sandbox directly and would bypass
// Kumochi's permission layer (workspace allowlist, phone confirmation, audit log, kill switch).
export default disableTool();
