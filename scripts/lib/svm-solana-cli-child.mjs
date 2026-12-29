/**
 * Watch a Solana CLI child so it cannot outlive the upgrade command.
 * Stdin stays open while the parent lives. Parent death closes stdin and this
 * process SIGKILLs the CLI child.
 */
import { spawn } from "node:child_process";

const [command, ...args] = process.argv.slice(2);
if (command == null || command.trim() === "") {
  process.exit(127);
}

const child = spawn(command, args, {
  env: process.env,
  stdio: ["ignore", "inherit", "inherit"],
});

const stop = () => {
  if (child.pid == null) return;
  try {
    process.kill(child.pid, "SIGKILL");
  } catch {
    /* already gone */
  }
};

process.stdin.resume();
process.stdin.on("end", stop);
process.stdin.on("close", stop);

child.on("error", () => {
  process.exit(127);
});
child.on("exit", (code, signal) => {
  if (signal != null) process.exit(1);
  process.exit(code ?? 1);
});
