import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { macProgram } from "../mac-program";

const folder = () => mkdtempSync(join(tmpdir(), "calls-mac-"));
const text = (file: Uint8Array) => new TextDecoder().decode(file);
const release = { version: "9.0.0", address: "https://example.com/Calls.zip", sha256: createHash("sha256").update("the program").digest("hex") };

test("Calls for Mac comes from the release once, and only when it is the released file", async () => {
  const kept = folder();
  let asked = 0;
  const gives = (body: string) => (async () => ((asked += 1), new Response(body))) as typeof fetch;
  await assert.rejects(macProgram(join(kept, "none"), kept, release, gives("another program")), /not the released file/u);
  assert.equal(existsSync(join(kept, "Calls-9.0.0.zip")), false);
  assert.equal(text(await macProgram(join(kept, "none"), kept, release, gives("the program"))), "the program");
  assert.equal(text(await macProgram(join(kept, "none"), kept, release, gives("not asked"))), "the program");
  assert.equal(asked, 2);
  writeFileSync(join(kept, "Calls-9.0.0.zip"), "changed on the disk");
  assert.equal(text(await macProgram(join(kept, "none"), kept, release, gives("the program"))), "the program");
  await assert.rejects(macProgram(join(folder(), "none"), folder(), release, (async () => new Response("", { status: 404 })) as typeof fetch), /could not be downloaded: 404/u);
});

test("a build in the plugin's own folder comes before the release", async () => {
  const built = join(folder(), "Calls.zip");
  writeFileSync(built, "my build");
  assert.equal(text(await macProgram(built, folder(), release, (() => assert.fail("no download expected")) as typeof fetch)), "my build");
});
