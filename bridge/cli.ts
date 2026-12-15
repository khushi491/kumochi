import { loadConfig } from "../agent/lib/policy/config.ts";
import { engageKillSwitch, readKillSwitch, releaseKillSwitch } from "../agent/lib/policy/kill-switch.ts";
import { killPendingApprovals } from "../agent/lib/policy/approvals.ts";
import { readAudit } from "../agent/lib/policy/audit.ts";

// Local operator CLI on the PC: npm run kill | npm run unkill | npm run status | npm run audit
const cmd = process.argv[2];
const config = await loadConfig();
switch (cmd) {
  case "kill":
    console.log(await engageKillSwitch(config.stateDir, "cli", "local CLI"));
    console.log("pending cancelled:", await killPendingApprovals(config.stateDir, "cli"));
    break;
  case "unkill":
    console.log(await releaseKillSwitch(config.stateDir, "cli"));
    break;
  case "status":
    console.log(JSON.stringify({ killSwitch: await readKillSwitch(config.stateDir), workspace: config.workspaceRoot, stateDir: config.stateDir }, null, 2));
    break;
  case "audit":
    for (const e of await readAudit(config.stateDir, 200)) console.log(JSON.stringify(e));
    break;
  default:
    console.log("usage: node bridge/cli.ts kill|unkill|status|audit");
    process.exit(1);
}
