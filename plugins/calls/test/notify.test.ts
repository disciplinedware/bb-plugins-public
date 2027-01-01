// The real sender against a stand-in program in a temporary home: no message leaves the computer.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runNotify } from "../notify";

test("a hint goes to the user's own program: its arguments as written, the text on standard input", async () => {
  const home = mkdtempSync(join(tmpdir(), "calls-home-"));
  const seen = join(home, "seen.txt");
  writeFileSync(join(home, "notify.sh"), `#!/bin/sh\nprintf 'args=%s\\n' "$*" > "${seen}"\ncat >> "${seen}"\n`, { mode: 0o700 });
  const realHome = process.env.HOME;
  process.env.HOME = home;
  try {
    await runNotify("~/notify.sh --now", "ask: Ask who signs the contract", 30);
    await assert.rejects(runNotify("~/missing.sh", "ask", 30), /ENOENT/u);
  } finally {
    process.env.HOME = realHome;
  }
  assert.equal(readFileSync(seen, "utf8"), "args=--now\nask: Ask who signs the contract");
});
