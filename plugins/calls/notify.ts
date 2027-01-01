// The way a hint reaches the user off a shared screen: a program of the user's own gets it.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

/** Runs `command`, a program and its arguments with spaces between, without a shell; the text goes to its standard input. */
export function runNotify(command: string, text: string, seconds: number): Promise<void> {
  const [program = "", ...args] = command.trim().split(/\s+/u);
  return new Promise((resolve, reject) => {
    const child = spawn(program.startsWith("~/") ? join(homedir(), program.slice(2)) : program, args, { stdio: ["pipe", "ignore", "pipe"], timeout: seconds * 1000 });
    let errors = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => (errors = (errors + chunk).slice(-500)));
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${program} failed: ${errors.trim()}`))));
    child.stdin.end(text);
  });
}
