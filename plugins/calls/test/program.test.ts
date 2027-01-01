import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { SPEECH_MODELS, states, type ProgramState } from "../listener/program";
import { fromProgram, NOT_HEARD } from "../listener/use-listener";

const state: ProgramState = {
  version: "1.0.0", speechModel: "gigaam-multilingual-v2", model: { state: "ready", loadedBytes: 660, totalBytes: 660, message: "" }, voices: { state: "ready", loadedBytes: 398, totalBytes: 398, message: "" }, phase: "listening", callId: "one", stretchId: "s1", startedAt: 100, callSound: true, callSoundProblem: "", callSoundHeard: true, peopleLost: false,
  soundLost: false, speaking: { them: true }, lines: [{ id: 1, speaker: "them", start: 1, end: 2, text: "Hello", sttMs: 300 }], waiting: 0, unsaved: 0, unsavedWhy: "", error: "", undelivered: "",
};

test("states come whole when the stream cuts them anywhere, also inside a letter", async () => {
  const bytes = new TextEncoder().encode([{ ...state, error: "Olá, tudo bem? ✓" }, { ...state, error: "two" }].map((s) => `data: ${JSON.stringify(s)}\n\n`).join(""));
  const got: string[] = [];
  const body = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7)); c.close(); } });
  for await (const s of states(body)) got.push(s.error);
  assert.deepEqual(got, ["Olá, tudo bem? ✓", "two"]);
});

test("the page shows the program's state in its own words", () => {
  const here = (change: Partial<ProgramState>, starting: string | null = null) => fromProgram({ is: "here", state: { ...state, ...change }, starting });
  const on = here({});
  assert.deepEqual([on.phase, on.startedAt, on.callSoundProblem, on.error, on.drafts.them, on.drafts.user, on.models.exact.state], ["listening", 100, null, null, "…", "", "ready"]);
  assert.equal(here({ callSoundHeard: false }).callSoundProblem, NOT_HEARD);
  assert.equal(here({ callSound: false, callSoundProblem: "not allowed" }).callSoundProblem, "not allowed");
  assert.equal(here({ phase: "idle", error: "Phrases lost: 1." }).error, "Phrases lost: 1.");
  assert.equal(here({ phase: "idle" }, "one").phase, "starting");
  assert.deepEqual(fromProgram({ is: "asks", state: null, broke: null, starting: "one" }).asks, "program");
  assert.equal(fromProgram({ is: "absent", state: null, broke: null, starting: null }).phase, "idle");
  const broke = fromProgram({ is: "absent", state: null, broke: { ...state, unsaved: 2 }, starting: null });
  assert.deepEqual([broke.phase, broke.stretchId, /Phrases lost: 2/.test(broke.error ?? "")], ["idle", "s1", true]);
});

/** The program as the page meets it: a stream of states, Start and Stop. Each test gets its own copy of the page's link. */
async function link(t: TestContext, options: { start?: () => Promise<Response> } = {}) {
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform: "MacIntel", maxTouchPoints: 0, sendBeacon: (url: string, body: Blob) => { asked.push(url); return body.size > 0; } } });
  const asked: string[] = [];
  const program = { runs: true, state: { ...state, phase: "idle", callId: "" } as ProgramState, streams: [] as ReadableStreamDefaultController<Uint8Array>[] };
  const event = () => new TextEncoder().encode(`data: ${JSON.stringify(program.state)}\n\n`);
  const tell = (change: Partial<ProgramState>) => { program.state = { ...program.state, ...change }; for (const s of program.streams) s.enqueue(event()); };
  const cut = () => { for (const s of program.streams.splice(0)) s.error(new TypeError("network error")); };
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    asked.push(path);
    if (!program.runs) throw new TypeError("Failed to fetch");
    if (path === "/state") return new Response(new ReadableStream({ start(c) { program.streams.push(c); c.enqueue(event()); } }));
    if (path === "/start") {
      const answer = options.start?.() ?? Promise.resolve(Response.json({ error: "" }));
      return Promise.race([answer, new Promise<Response>((_, no) => init?.signal?.addEventListener("abort", () => no(new DOMException("aborted", "AbortError"))))]);
    }
    if (path === "/stop") tell({ phase: "idle" });
    return Response.json({ error: "" });
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = (await import(`../listener/program?copy=${Math.random()}`)) as typeof import("../listener/program");
  const rest = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
  const pass = async (seconds: number) => { for (let i = 0; i < seconds; i++) { t.mock.timers.tick(1000); await rest(); } };
  return { page, program, asked, tell, cut, rest, pass };
}

test("Stop ends a Start that waits for the folder of the call or for Allow", async (t) => {
  const { page, asked, rest } = await link(t, { start: () => new Promise(() => undefined) });
  void page.followProgram();
  await rest();
  let folder = (_: string) => undefined as void;
  const first = page.startProgram(() => new Promise((r) => (folder = r)));
  await page.stopProgram();
  assert.equal(page.programNow().starting, null);
  folder("one");
  await first;
  assert.ok(!asked.includes("/start"));
  const second = page.startProgram(async () => "one");
  await rest();
  assert.ok(asked.includes("/start"));
  await page.stopProgram();
  await second;
  assert.equal(page.programNow().starting, null);
});

test("a stream that breaks again and again ends no recording; for a program that is gone BB is told to look", async (t) => {
  const { page, program, asked, tell, cut, rest, pass } = await link(t);
  void page.followProgram();
  await rest();
  tell({ phase: "listening", callId: "one" });
  for (let i = 0; i < 7; i++) {
    cut();
    await pass(1);
    assert.equal(page.programNow().state?.phase, "listening");
  }
  assert.ok(!asked.some((path) => /listen_(end|lost)$/u.test(path)));
  program.runs = false;
  cut();
  await pass(6);
  assert.deepEqual([page.programNow().is, asked.filter((path) => path.endsWith("listen_lost")).length, asked.some((path) => path.endsWith("listen_end"))], ["absent", 1, false]);
  // It is back with no call: now the recording is over for sure.
  program.runs = true;
  tell({ phase: "listening", callId: "one" });
  void page.followProgram();
  await rest();
  cut();
  program.state = { ...program.state, phase: "idle", callId: "" };
  await pass(2);
  assert.ok(asked.some((path) => path.endsWith("listen_end")));
});

test("the start of a call goes over into the program's state without a gap", async (t) => {
  const { page, tell, rest } = await link(t);
  void page.followProgram();
  await rest();
  const seen: boolean[] = [];
  page.watchProgram(() => seen.push(page.programNow().starting !== null || page.programNow().state?.phase !== "idle"));
  const started = page.startProgram(async () => "one");
  await rest();
  tell({ phase: "starting", callId: "one" });
  await started;
  tell({ phase: "listening" });
  await rest();
  assert.ok(seen.length > 2 && seen.every(Boolean));
});

test("only an older program asks for a new one", async () => {
  const { isOlder } = await import("../listener/program");
  assert.deepEqual([isOlder("1.0.0", "1.0.1"), isOlder("1.9.0", "1.10.0"), isOlder("1.1.0", "1.0.9"), isOlder("1.0.0", "1.0.0")], [true, true, false, false]);
});

test("the choice of a speech model goes to the program, and its refusal comes back", async (t) => {
  const { page, asked, rest } = await link(t);
  void page.followProgram();
  await rest();
  await page.chooseSpeechModel(page.SPEECH_MODELS[1]!.name);
  assert.ok(asked.includes("/speech-model"));
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "Calls for Mac listens to a call. Try again after it" }, { status: 409 }));
  await assert.rejects(page.chooseSpeechModel("x"), /after it/);
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("Failed to fetch"); });
  await assert.rejects(page.chooseSpeechModel("x"), /Calls for Mac does not answer/);
});

test("the README names the languages of each speech model of the program, and of the page", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const rows = readme.split("\n").filter((line) => / \| (yes|no) \| (yes|no) \| (yes|no) \|$/.test(line)).map((line) => line.slice(2, -2).split(" | "));
  const named = (column: number) => rows.filter((row) => row[column] === "yes").flatMap((row) => row[0]!.split(", ")).sort();
  const [parakeet, gigaam] = SPEECH_MODELS.map((m) => m.languages);
  assert.deepEqual([named(1), named(2), named(3)], [parakeet, gigaam, parakeet]);
});
