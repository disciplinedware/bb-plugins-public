// The real listener with an invented browser: sound tracks and speech workers that the test drives. No sound, no model.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { HeardLine, ListenerOptions, ListenerServer } from "../listener/listener";

class Track {
  onended: (() => void) | null = null;
  private give: ((read: { value?: unknown; done: boolean }) => void) | null = null;
  private waiting: unknown[] = [];
  constructor(readonly kind = "audio") {}
  stop() {}
  read = () => new Promise<{ value?: unknown; done: boolean }>((resolve) => {
    if (this.waiting.length > 0) resolve({ value: this.waiting.shift(), done: false });
    else this.give = resolve;
  });
  /** Sound in pieces of 0.1 s, or longer ones. */
  async sound(loudness: number, seconds: number, pieceSeconds = 0.1) {
    for (let i = 0; i < Math.round(seconds / pieceSeconds); i += 1) {
      const piece = { sampleRate: 16000, numberOfFrames: 16000 * pieceSeconds, numberOfChannels: 1, close() {}, copyTo: (to: Float32Array) => void to.fill(i % 2 ? loudness : loudness * 0.9) };
      mock.timers.tick(pieceSeconds * 1000);
      if (this.give === null) this.waiting.push(piece);
      else { const give = this.give; this.give = null; give({ value: piece, done: false }); }
      await turn();
    }
  }
}
const turn = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

class FakeWorker {
  static all: FakeWorker[] = [];
  model = "";
  jobs: { id: number }[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor() { FakeWorker.all.push(this); }
  postMessage(message: { type: string; model?: string; id?: number }) {
    if (message.type === "load") this.model = message.model ?? "";
    else this.jobs.push({ id: message.id ?? 0 });
  }
  terminated = false;
  terminate() { this.terminated = true; }
  say(data: object) { this.onmessage?.({ data }); }
}

const options: ListenerOptions = {
  workerUrl: "w", speech: { revision: "r" } as ListenerOptions["speech"], minLoudness: 0.01, pauseMs: 700, maxPhraseSeconds: 15, minPhraseSeconds: 0.3,
  withCallSound: true, maxMinutes: 180, prepareSeconds: 45, freeModelMinutes: 10, stopSeconds: 5, beatSeconds: 5, answerSeconds: 10, lostSeconds: 60,
};

let copy = 0;
/** A listener of its own for each test, recording a microphone and a shared tab. */
async function listen(server: Partial<ListenerServer> = {}, quickReady: true | null = true) {
  mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000_000 });
  FakeWorker.all = [];
  const microphone = new Track();
  const tab = new Track();
  const stream = (track: Track) => ({ getTracks: () => [track], getAudioTracks: () => [track] });
  const define = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  define("MediaStreamTrackProcessor", class { readable; constructor({ track }: { track: Track }) { this.readable = { getReader: () => ({ read: track.read }) }; } });
  define("Worker", FakeWorker);
  define("localStorage", { getItem: () => null, setItem() {} });
  define("navigator", { userAgent: "test", maxTouchPoints: 0, mediaDevices: { getUserMedia: async () => stream(microphone), getDisplayMedia: async () => stream(tab) } });
  const listener = (await import(`../listener/listener.ts?copy=${++copy}`)) as typeof import("../listener/listener");
  const sent: HeardLine[] = [];
  const ended: string[] = [];
  await listener.startListening({
    start: async () => ({ stretchId: "c", callId: "globex" }), line: async (_, line) => { sent.push(line); return { kept: true }; }, beat: async () => ({ go: true }),
    end: async (_, reason) => void ended.push(reason), leave() {}, ...server,
  }, options);
  const [quick] = FakeWorker.all;
  if (quickReady) quick.say({ type: "ready", prepareMs: 1 });
  return { ...listener, microphone, tab, sent, ended, quick, exact: () => FakeWorker.all[1] };
}
/** Lets fake time pass in small steps, with everything that waits for it. */
async function pass(seconds: number) {
  for (let i = 0; i < seconds * 5; i += 1) { mock.timers.tick(200); await turn(); }
}

test("the words stay on the page while the server has not answered yet, and an echo leaves", async () => {
  let answer: (kept: { kept: boolean }) => void = () => undefined;
  const l = await listen({ line: () => new Promise((resolve) => (answer = resolve)) });
  try {
    await l.microphone.sound(0.1, 1);
    await l.microphone.sound(0, 1);
    l.quick.say({ type: "text", id: l.quick.jobs[0].id, text: "Hello", ms: 5 });
    assert.deepEqual(l.listenerState().lines.map((line) => line.text), ["Hello"]);
    answer({ kept: false });
    await turn();
    assert.deepEqual(l.listenerState().lines, []);
  } finally { mock.timers.reset(); }
});

test("a line without an answer is sent again; a server that never answers ends the recording and the page tells what is lost", async () => {
  let tries = 0;
  let alive = true;
  const never = new Promise<never>(() => undefined);
  const l = await listen({ beat: () => (alive ? Promise.resolve({ go: true }) : never), line: () => { tries += 1; return never; } });
  try {
    await l.microphone.sound(0.1, 1);
    await l.microphone.sound(0, 1);
    l.quick.say({ type: "text", id: l.quick.jobs[0].id, text: "Hello", ms: 5 });
    await pass(30);
    assert.ok(tries >= 2, String(tries));
    alive = false;
    await pass(100);
    assert.deepEqual(l.ended, ["the server did not answer"]);
    assert.equal(l.listenerState().phase, "idle");
    assert.match(l.listenerState().error ?? "", /did not answer\./u);
    assert.equal(l.listenerState().unsaved, 1);
    assert.deepEqual(l.listenerState().lines.map((line) => line.text), ["Hello"], "the words stay on the page");
  } finally { mock.timers.reset(); }
});

test("the words of a stop without the server are saved when it is back", async () => {
  let away = true;
  let ends = 0;
  const saved: string[] = [];
  const l = await listen({
    line: async (_, line) => { if (away) throw new Error("connection lost"); saved.push(line.text); return { kept: true }; },
    end: async () => { if (away) throw new Error("connection lost"); ends += 1; },
  });
  try {
    await l.microphone.sound(0.1, 1);
    await l.microphone.sound(0, 1);
    l.quick.say({ type: "text", id: l.quick.jobs[0].id, text: "Hello", ms: 5 });
    await l.microphone.sound(0, 20);
    assert.deepEqual([l.listenerState().unsaved, l.listenerState().unsavedWhy], [1, "connection lost"]);
    // The next phrase does not take the warning away.
    await l.microphone.sound(0.1, 1);
    await l.microphone.sound(0, 1);
    l.quick.say({ type: "text", id: l.quick.jobs.at(-1)!.id, text: "Again", ms: 5 });
    await turn();
    assert.ok(l.listenerState().unsaved >= 1);
    void l.stopListening();
    await pass(10);
    assert.equal(l.listenerState().unsaved, 2);
    away = false;
    await pass(6);
    assert.deepEqual(saved, ["Hello", "Again"]);
    assert.deepEqual([l.listenerState().error, l.listenerState().unsaved, ends], [null, 0, 1]);
  } finally { mock.timers.reset(); }
});

test("a server that is back and says no ends the tries after a while, and the page keeps their words", async () => {
  let ends = 0;
  let tries = 0;
  const listener: { Refused?: new (text: string) => Error } = {};
  const no = () => new listener.Refused!("the call was deleted");
  const l = await listen({ line: async () => { tries += 1; throw no(); }, end: async () => { ends += 1; throw no(); } });
  listener.Refused = l.Refused;
  try {
    await l.microphone.sound(0.1, 1);
    await l.microphone.sound(0, 1);
    l.quick.say({ type: "text", id: l.quick.jobs[0].id, text: "Hello", ms: 5 });
    void l.stopListening();
    await pass(30);
    assert.equal(l.listenerState().unsaved, 1);
    await pass(80);
    assert.equal(l.listenerState().unsaved, 0);
    assert.match(l.listenerState().undelivered ?? "", /last phrases of the call globex: the call was deleted\. .*"Hello"/u);
    const before = [tries, ends];
    await pass(60);
    assert.deepEqual([tries, ends], before, "no more tries");
  } finally { mock.timers.reset(); }
});

test("sound that a stuck model cannot take waits up to ten minutes; what comes later is lost and said", async () => {
  const l = await listen();
  try {
    // The quick model hangs and the exact one still downloads: the sound waits meanwhile.
    const speak = async (minutes: number) => { for (let i = 0; i < minutes * 4; i += 1) { l.exact().say({ type: "progress", loadedBytes: 1, totalBytes: 9 }); await l.microphone.sound(0.1, 14, 1); await l.microphone.sound(0, 1, 1); } };
    void l.quick;
    await speak(9);
    assert.doesNotMatch(l.listenerState().error ?? "", /too slow/u);
    await speak(3);
    assert.match(l.listenerState().error ?? "", /too slow/u);
    const { waiting } = l.listenerState();
    await speak(1);
    assert.equal(l.listenerState().waiting, waiting);
  } finally { mock.timers.reset(); }
});

test("a quick model that never comes makes way for the exact one, and the sound that waited becomes text", async () => {
  const l = await listen({}, null);
  try {
    await l.microphone.sound(0.1, 1);
    await l.microphone.sound(0, 1);
    l.quick.say({ type: "progress", loadedBytes: 1, totalBytes: 9 });
    await pass(80);
    assert.equal(l.exact(), undefined);
    await pass(12);
    assert.equal(l.listenerState().models.quick.state, "failed");
    assert.equal(l.exact().model, "exact");
    l.exact().say({ type: "ready", prepareMs: 1 });
    l.exact().say({ type: "text", id: l.exact().jobs[0].id, text: "Kept", ms: 5 });
    await turn();
    assert.deepEqual([l.sent.map((line) => line.text), l.listenerState().phase], [["Kept"], "listening"]);
  } finally { mock.timers.reset(); }
});

test("lines of an earlier recording that the server refuses for good stay with their words during the next one and at its end, beside its own problems", async () => {
  const listener: { Refused?: new (text: string) => Error } = {};
  let calls = 0;
  const server = { start: async () => ({ stretchId: `c${calls += 1}`, callId: `call-${calls}` }), line: async (stretchId: string) => { if (stretchId === "c1") throw new listener.Refused!("the call was deleted"); return { kept: true }; } };
  const l = await listen(server);
  listener.Refused = l.Refused;
  try {
    await l.microphone.sound(0.1, 1);
    await l.microphone.sound(0, 1);
    l.quick.say({ type: "text", id: l.quick.jobs[0].id, text: "Hello", ms: 5 });
    void l.stopListening();
    await pass(20);
    await l.startListening({ beat: async () => ({ go: true }), end: async () => undefined, leave() {}, ...server }, options);
    await pass(70);
    const lost = /last phrases of the call call-1: the call was deleted\. .*"Hello"/u;
    assert.match(l.listenerState().undelivered ?? "", lost);
    assert.deepEqual([l.listenerState().phase, l.listenerState().error], ["listening", null]);
    void l.stopListening();
    await pass(8);
    assert.equal(l.listenerState().phase, "idle");
    assert.match(l.listenerState().undelivered ?? "", lost);
    await l.startListening({ beat: async () => ({ go: true }), end: async () => undefined, leave() {}, ...server }, options);
    assert.equal(l.listenerState().undelivered, null);
  } finally { mock.timers.reset(); }
});

test("a slow computer finishes its queue after Stop as long as text still comes", async () => {
  const l = await listen();
  try {
    // Three jobs for the model: the phrases of one speaker in a row go together.
    for (const track of [l.microphone, l.tab, l.microphone]) { await track.sound(0.1, 1); await track.sound(0, 1); }
    void l.stopListening();
    for (let i = 0; i < 3; i += 1) {
      await pass(4);
      l.quick.say({ type: "text", id: l.quick.jobs[i].id, text: `Phrase ${i}`, ms: 4000 });
      await turn();
    }
    await pass(2);
    assert.deepEqual(l.sent.map((line) => line.text), ["Phrase 0", "Phrase 1", "Phrase 2"]);
    assert.equal(l.listenerState().error, null);
  } finally { mock.timers.reset(); }
});

test("the page says why the server ended the recording", async () => {
  const l = await listen({ beat: async () => ({ go: false, reason: "the BB server restarted during the call" }) });
  try {
    await l.microphone.sound(0, 1);
    await pass(8);
    assert.match(l.listenerState().error ?? "", /server restarted/u);
  } finally { mock.timers.reset(); }
});

test("when sharing ends in the middle of a phrase, that phrase becomes a line at once", async () => {
  const l = await listen();
  try {
    await l.tab.sound(0.1, 1);
    l.tab.onended?.();
    assert.equal(l.quick.jobs.length, 1);
    l.quick.say({ type: "text", id: l.quick.jobs[0].id, text: "Bye", ms: 5 });
    await turn();
    assert.deepEqual(l.sent.map((line) => [line.speaker, line.text]), [["them", "Bye"]]);
    assert.equal(l.listenerState().callSound, false);
  } finally { mock.timers.reset(); }
});

test("a silent microphone is told while the shared tab still gives sound", async () => {
  const l = await listen();
  try {
    await l.tab.sound(0.1, 5);
    assert.equal(l.listenerState().soundLost, true);
    await l.microphone.sound(0, 1);
    await pass(1.2);
    assert.equal(l.listenerState().soundLost, false);
  } finally { mock.timers.reset(); }
});

test("an error of one phrase leaves with the next good one", async () => {
  const l = await listen();
  try {
    for (const answer of [{ type: "phrase-failed", message: "x" }, { type: "text", text: "Good", ms: 5 }]) {
      await l.microphone.sound(0.1, 1);
      await l.microphone.sound(0, 1);
      l.quick.say({ ...answer, id: l.quick.jobs.at(-1)?.id });
      assert.equal(l.listenerState().error === null, answer.type === "text");
    }
  } finally { mock.timers.reset(); }
});

test("a phrase the exact model fails on, or hangs on, goes to the quick one, which comes back", async () => {
  for (const hangs of [false, true]) {
    const l = await listen();
    try {
      l.exact().say({ type: "ready", prepareMs: 1 });
      await l.microphone.sound(0.1, 0.5);
      await l.microphone.sound(0, 1);
      assert.equal(l.exact().jobs.length, 1);
      if (hangs) {
        for (let i = 0; i < 46; i += 1) await l.microphone.sound(0, 1);
      } else l.exact().say({ type: "phrase-failed", id: l.exact().jobs[0].id, message: "device lost" });
      assert.equal(l.listenerState().models.exact.state, "failed");
      const again = FakeWorker.all[2];
      assert.equal(again.model, "quick");
      again.say({ type: "ready", prepareMs: 1 });
      again.say({ type: "text", id: again.jobs[0].id, text: "Kept", ms: 5 });
      await turn();
      assert.deepEqual(l.sent.map((line) => line.text), ["Kept"]);
    } finally { mock.timers.reset(); }
  }
});

test("Stop while listening still starts ends it without an error", async () => {
  let ready: (stretch: { stretchId: string; callId: string }) => void = () => undefined;
  const ended: string[] = [];
  const started = listen({ start: () => new Promise((resolve) => (ready = resolve)), end: async (_, reason) => void ended.push(reason) });
  try {
    // The module loads in real time, so wait for it.
    while (FakeWorker.all.length === 0) await new Promise((resolve) => setImmediate(resolve));
    const listener = (await import(`../listener/listener.ts?copy=${copy}`)) as typeof import("../listener/listener");
    assert.equal(listener.listenerState().phase, "starting");
    await listener.stopListening();
    ready({ stretchId: "c", callId: "globex" });
    await started;
    assert.deepEqual(ended, ["stopped by the user"]);
    assert.deepEqual([listener.listenerState().phase, listener.listenerState().error], ["idle", null]);
  } finally { mock.timers.reset(); }
});

const alive = () => FakeWorker.all.filter((worker) => !worker.terminated).length;

test("a model without a call leaves the memory after its time, and the next Start brings it back", async () => {
  const l = await listen();
  try {
    l.exact().say({ type: "ready", prepareMs: 1 });
    await pass(11 * 60 / 5);
    assert.ok(alive() > 0, "a call that is listened to keeps its model");
    await l.stopListening();
    mock.timers.tick(9 * 60_000);
    assert.ok(alive() > 0);
    mock.timers.tick(2 * 60_000);
    assert.equal(alive(), 0);
    assert.deepEqual([l.listenerState().models.quick.state, l.listenerState().models.exact.state], ["none", "none"]);
    l.prepareModel(options);
    assert.equal(alive(), 1);
    // Still loading after the time: a slow line may finish its download, one that gives nothing more is let go.
    mock.timers.tick(11 * 60_000);
    assert.equal(alive(), 1);
    FakeWorker.all.at(-1)!.say({ type: "progress", loadedBytes: 5, totalBytes: 10 });
    mock.timers.tick(9 * 60_000);
    assert.equal(alive(), 1);
    mock.timers.tick(10 * 60_000);
    assert.equal(alive(), 0);
  } finally { mock.timers.reset(); }
});

test("a newer version of the plugin frees the old one's models at once, or after the Stop of its call", async () => {
  const l = await listen();
  try {
    const leave = l.enterWindow();
    leave();
    assert.equal(alive(), 2, "the call goes on");
    const stopping = l.stopListening();
    await pass(6);
    await stopping;
    await pass(1);
    assert.equal(alive(), 0);
    l.prepareModel(options);
    assert.equal(alive(), 0, "the old version loads nothing again");
    const leaveAgain = l.enterWindow();
    l.prepareModel(options);
    assert.equal(alive(), 1);
    leaveAgain();
    assert.equal(alive(), 0);
  } finally { mock.timers.reset(); }
});

test("Stop works while the browser's window still waits; sound that comes later is let go", async () => {
  await listen().then((l) => l.stopListening());
  let choose: (stream: unknown) => void = () => undefined;
  const late = new Track();
  let stopped = false;
  late.stop = () => { stopped = true; };
  navigator.mediaDevices.getDisplayMedia = () => new Promise((resolve) => (choose = resolve as typeof choose));
  const l = (await import(`../listener/listener.ts?copy=${++copy}`)) as typeof import("../listener/listener");
  let asked = 0;
  FakeWorker.all = [];
  try {
    const started = l.startListening({ start: async () => { asked += 1; return { stretchId: "c", callId: "globex" }; }, line: async () => ({ kept: true }), beat: async () => ({ go: true }), end: async () => undefined, leave() {} }, options);
    assert.deepEqual([l.listenerState().phase, l.listenerState().asks], ["starting", "call sound"]);
    await l.stopListening();
    assert.deepEqual([l.listenerState().phase, l.listenerState().asks, l.listenerState().error], ["idle", null, null]);
    choose({ getTracks: () => [late], getAudioTracks: () => [late] });
    await started;
    assert.deepEqual([stopped, asked, FakeWorker.all.length, l.listenerState().phase], [true, 0, 0, "idle"]);
  } finally { mock.timers.reset(); }
});
