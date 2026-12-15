import { spawn, type ChildProcess } from "node:child_process";
import { isKilled } from "./kill-switch.ts";

export interface CommandResult {
  ok: boolean;
  exitCode: number | null;
  signal?: string | null;
  stdout: string;
  stderr: string;
  stoppedBy?: "kill_switch" | "timeout" | "cancelled";
}

const MAX_OUTPUT = 64 * 1024;

/** PIDs of command process groups started by this process, so the kill switch can stop them. */
const running = new Set<ChildProcess>();

function killTree(child: ChildProcess) {
  if (child.pid === undefined) return;
  try {
    // Negative pid kills the whole process group (detached: true makes the child a group leader).
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
}

export function killAllRunningCommands(): number {
  let n = 0;
  for (const c of running) {
    killTree(c);
    n++;
  }
  return n;
}

interface RunOptions {
  cwd: string;
  timeoutMs: number;
  stateDir: string;
  pollIntervalMs: number;
  signal?: AbortSignal;
}

function run(argv: string[], useShell: boolean, opts: RunOptions): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = useShell
      ? spawn(argv[0], { cwd: opts.cwd, shell: "/bin/bash", detached: true, stdio: ["ignore", "pipe", "pipe"] })
      : spawn(argv[0], argv.slice(1), { cwd: opts.cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    running.add(child);
    let stdout = "";
    let stderr = "";
    let stoppedBy: CommandResult["stoppedBy"];
    child.stdout?.on("data", (d: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += d.toString("utf8");
    });

    const timer = setTimeout(() => {
      stoppedBy = "timeout";
      killTree(child);
    }, opts.timeoutMs);
    const poll = setInterval(() => {
      void isKilled(opts.stateDir).then((k) => {
        if (k && !stoppedBy) {
          stoppedBy = "kill_switch";
          killTree(child);
        }
      });
      if (opts.signal?.aborted && !stoppedBy) {
        stoppedBy = "cancelled";
        killTree(child);
      }
    }, opts.pollIntervalMs);

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      clearInterval(poll);
      running.delete(child);
      resolve({
        ok: exitCode === 0 && !stoppedBy,
        exitCode,
        signal,
        stdout: stdout.slice(-MAX_OUTPUT),
        stderr: stderr.slice(-MAX_OUTPUT),
        stoppedBy,
      });
    };
    child.on("error", (err) => {
      stderr += String(err);
      finish(null, null);
    });
    child.on("close", (code, signal) => finish(code, signal));
  });
}

/** Runs an approved shell command with bash. Only call after phone approval. */
export function runShellCommand(command: string, opts: RunOptions): Promise<CommandResult> {
  return run([command], true, opts);
}

export type PackageManager = "npm" | "pnpm" | "pip" | "pip3";

const PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*(\[[a-zA-Z0-9,._-]+\])?(==[a-zA-Z0-9.*+!_-]+|@[a-zA-Z0-9.*+!_^-]+)?$/;

export function validatePackages(packages: string[]): string | undefined {
  if (packages.length === 0) return "No packages given.";
  for (const p of packages) {
    if (!PACKAGE_NAME.test(p)) return "Invalid package name: " + p;
  }
  return undefined;
}

/** Runs an approved install. Args are passed without a shell, and package names are validated. */
export function runInstall(manager: PackageManager, packages: string[], opts: RunOptions): Promise<CommandResult> {
  const argv = manager === "pip" || manager === "pip3" ? [manager, "install", ...packages] : [manager, "install", ...packages];
  return run(argv, false, opts);
}
