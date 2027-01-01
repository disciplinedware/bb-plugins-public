#!/usr/bin/env node
// Stands between the call's agent and BB, outside the model. BB draws an agent's text: a picture in it calls its address at once,
// and that address could carry private words out. This program starts the real agent program with the same arguments and takes
// addresses, pictures, HTML and links out of all that the agent shows. In requests to tools it takes out only its key: the server checks the rest itself.
// It also stamps each message to the agent with a key that only this installation knows: the hook in core/agent-limits.json refuses a message
// without it, so an agent that BB started without this filter reads nothing. The stamp is in the message, because a launcher or a sandbox may
// drop variables. While it runs, a file with its process number in the name tells the server so; without that file the user's own things stay
// closed to the agent.
import { spawn } from "node:child_process";
import { accessSync, constants, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { plain } from "./plain.mjs";

/** Keys whose value is a name or a number of the protocol, not a text of the agent; inside the input or the result of a tool they are text. */
const PROTOCOL = new Set(["id", "uuid", "session_id", "type", "subtype", "name", "role", "model", "signature", "tool_use_id", "parent_tool_use_id", "stop_reason", "request_id"]);
const OF_A_TOOL = new Set(["input", "tool_use_result"]);

/** The agent reads the key in each message, so it is taken out of all that the agent writes: into its chat and into requests to tools. */
const keyless = (text, stampKey) => (stampKey === "" ? text : text.replaceAll(stampKey, ""));
const shown = (text, stampKey) => plain(keyless(text, stampKey));
const cleaned = (value, key, ofTool, stampKey) => {
  if (typeof value === "string") return PROTOCOL.has(key) && !ofTool ? value : shown(value, stampKey);
  if (Array.isArray(value)) return value.map((one) => cleaned(one, key, ofTool, stampKey));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, cleaned(one, name, ofTool || OF_A_TOOL.has(name), stampKey)]));
  return value;
};
/** Requests between BB and the agent, and the agent's settings at its start: BB acts on them and draws none. */
const passes = ({ type, subtype }) => ["control_request", "control_response", "control_cancel_request"].includes(type) || (type === "system" && subtype === "init");
/** BB ends a line at these two characters too, and would lose the message. */
const oneLine = (json) => json.replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");

/** One line of the agent's output as BB may see it; null: BB does not get it. Text comes whole, never in pieces: a piece can hide half of an address. */
export function shownLine(line, stampKey) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return shown(line, stampKey);
  }
  if (message === null || typeof message !== "object" || passes(message)) return oneLine(keyless(line, stampKey));
  if (message.type === "stream_event" && message.event?.type === "content_block_delta") return null;
  return oneLine(JSON.stringify(cleaned(message, "", false, stampKey)));
}

/** One line of BB's input as the agent gets it: a message carries the stamp at its end, all else passes unchanged. */
export function stampedLine(line, stampKey) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return line;
  }
  if (message?.type !== "user" || message.message === undefined) return line;
  const stamp = `<calls-filtered-${stampKey}/>`;
  const { content } = message.message;
  const text = Array.isArray(content) ? content.findLast((part) => part.type === "text") : undefined;
  if (typeof content === "string") message.message.content = `${content}\n${stamp}`;
  else if (text !== undefined) text.text += `\n${stamp}`;
  else if (Array.isArray(content) && !content.some((part) => part.type === "tool_result")) content.push({ type: "text", text: stamp });
  return JSON.stringify(message);
}

/** Calls `each` with every whole line of a stream, and with the rest at its end. */
function lines(stream, each, end) {
  const decoder = new StringDecoder("utf8");
  let parts = [];
  stream.on("data", (data) => {
    const [more, ...next] = decoder.write(data).split("\n");
    parts.push(more);
    for (const one of next) {
      each(parts.join(""));
      parts = [one];
    }
  });
  stream.on("end", () => {
    each(parts.join("") + decoder.end());
    end?.();
  });
}

/** A bare name is looked for as BB looks for Claude Code: in PATH, then where its installers put it. */
export function programPath(name, env) {
  if (name.includes("/")) return name;
  const places = [...(env.PATH ?? "").split(delimiter).filter((folder) => folder !== ""), join(homedir(), ".local", "bin"), join(homedir(), ".claude", "local"), "/opt/homebrew/bin", "/usr/local/bin"];
  return places.map((folder) => join(folder, name)).find((path) => {
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }) ?? name;
}

function main() {
  const { CALLS_AGENT: agent, CALLS_FILTER_FILE: mark, CALLS_FILTER_KEY: stampKey, ...all } = process.env;
  // The variable that led BB here would lead the agent program here too.
  const env = Object.fromEntries(Object.entries(all).filter(([, value]) => value !== process.argv[1]));
  if (!agent || !mark || !stampKey) {
    console.error("calls: the output filter was started without its settings");
    process.exit(1);
  }
  const child = spawn(programPath(agent, env), process.argv.slice(2), { env, stdio: ["pipe", "pipe", "inherit"] });
  // One mark for each process: BB can run two for one chat for a while.
  const own = `${mark}.${process.pid}`;
  writeFileSync(own, "", { mode: 0o600 });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  child.on("error", (error) => {
    console.error(`calls: the agent program did not start: ${error.message}`);
    process.exit(1);
  });
  lines(child.stdout, (line) => {
    const out = line === "" ? null : shownLine(line, stampKey);
    if (out !== null) process.stdout.write(`${out}\n`);
  });
  // The agent program ended before it read all: its exit code tells it.
  child.stdin.on("error", () => {});
  lines(process.stdin, (line) => line !== "" && child.stdin.write(`${stampedLine(line, stampKey)}\n`), () => child.stdin.end());
  child.on("close", (code, signal) => {
    rmSync(own, { force: true });
    process.exitCode = signal === null ? (code ?? 1) : 1;
    process.stdin.destroy(); // BB may hold it open
  });
}
if (process.argv[1]?.endsWith("output-filter.mjs") && import.meta.url === new URL(`file://${process.argv[1]}`).href) main();
