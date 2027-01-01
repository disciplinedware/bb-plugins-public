// Calls for Mac (mac/listener), seen from this window: it hears the call in place of the page. The page talks to it directly on
// this computer, so BB and its agents get no way to start a recording. One open stream brings each change; nothing is polled.
import program from "../mac/listener/program.json";

const ADDRESS = `http://127.0.0.1:${program.port}`;
export const PROGRAM_VERSION = program.version;
/** The speech models that the user can choose from. */
export const SPEECH_MODELS: readonly { name: string; title: string; note: string; languages: string[] }[] = program.speechModels;
/** The program's answer to a page that it does not know yet (control.go). */
const NOT_ALLOWED = 403;

interface ProgramModel { state: "loading" | "ready" | "failed"; loadedBytes: number; totalBytes: number; message: string }
/** What the program tells: State in mac/listener/listen/state.go. */
export interface ProgramState {
  version: string;
  /** The name of the chosen one of SPEECH_MODELS, and how it stands. */
  speechModel: string;
  model: ProgramModel;
  /** Tells people apart. */
  voices: ProgramModel;
  phase: "idle" | "starting" | "listening" | "stopping";
  callId: string;
  stretchId: string;
  startedAt: number;
  callSound: boolean;
  callSoundProblem: string;
  callSoundHeard: boolean;
  soundLost: boolean;
  peopleLost: boolean;
  speaking: Partial<Record<"user" | "them", boolean>>;
  lines: { id: number; speaker: "user" | "them"; start: number; end: number; text: string; sttMs: number }[];
  waiting: number;
  unsaved: number;
  unsavedWhy: string;
  error: string;
  /** Phrases that BB refused for good, with their words. */
  undelivered: string;
}

/** absent: not installed or not running; asks: it runs, and asks at the first Start whether this page may record. `broke`: the last state of a program that ended while it recorded. */
export type Program = { is: "absent" | "asks"; state: null; broke: ProgramState | null; starting: string | null } | { is: "here"; state: ProgramState; starting: string | null };

let now: Program = { is: "absent", state: null, broke: null, starting: null };
/** The Start that waits for BB, for the user's Allow or for the program's first state. Stop ends it at once. */
let start: AbortController | null = null;
let connection: AbortController | null = null;
let looking = false;
const watchers = new Set<() => void>();
function set(next: Program): void {
  now = next;
  for (const watcher of watchers) watcher();
}
export const programNow = (): Program => now;
export function watchProgram(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
}

export const isMac = () => typeof navigator !== "undefined" && navigator.platform.startsWith("Mac") && navigator.maxTouchPoints <= 1;

/** A stream can break while the program lives. After this many tries, a second apart, the page takes the program for ended. */
const TRIES = 5;
const TRY_AGAIN_MS = 1000;
/** Follows the program until it ends. Does nothing while it is followed already. */
export async function followProgram(): Promise<void> {
  if (connection !== null || !isMac()) return;
  const mine = (connection = new AbortController());
  let asks = false;
  for (let tries = 0; tries < TRIES; tries++) {
    if (tries > 0) await new Promise((resolve) => setTimeout(resolve, TRY_AGAIN_MS));
    if (connection !== mine) return;
    try {
      const response = await fetch(`${ADDRESS}/state`, { signal: mine.signal });
      asks = response.status === NOT_ALLOWED;
      if (response.ok && response.body !== null) {
        for await (const state of states(response.body)) {
          // The program ended and was opened again before this page saw it.
          if (state.callId === "") tellBB("listen_end", recording());
          tries = 0;
          set({ is: "here", state, starting: state.phase === "idle" ? now.starting : null });
        }
      }
    } catch {
      // Not running, or it ended.
    }
    // Without a recording the next look at the page is soon enough.
    if (asks || now.state === null || now.state.phase === "idle") break;
  }
  if (connection !== mine) return;
  connection = null;
  const recorded = recording();
  // Only this page may have lost it: BB waits for the next sign of life of the program itself.
  tellBB("listen_lost", recorded);
  set({ is: asks ? "asks" : "absent", state: null, broke: recorded ?? (now.is === "here" ? null : now.broke), starting: now.starting });
}

const recording = () => (now.state !== null && now.state.phase !== "idle" ? now.state : null);
/** Without it BB waits for minutes before it gives the call up. */
function tellBB(what: "listen_end" | "listen_lost", lost: ProgramState | null): void {
  if (lost !== null) navigator.sendBeacon(`/api/v1/plugins/calls/rpc/${what}`, new Blob([JSON.stringify({ stretchId: lost.stretchId, ...(what === "listen_end" ? { reason: "Calls for Mac ended" } : {}) })], { type: "application/json" }));
}

/** Server-sent events: each is one line "data: {…}" and an empty line. */
export async function* states(body: ReadableStream<Uint8Array>): AsyncGenerator<ProgramState> {
  const reader = body.pipeThrough(new TextDecoderStream() as unknown as ReadableWritablePair<string, Uint8Array>).getReader();
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    text += value;
    const events = text.split("\n\n");
    text = events.pop() ?? "";
    // Only the last one counts: each has the whole state.
    const last = events.at(-1);
    if (last !== undefined) yield JSON.parse(last.replace(/^data: /, "")) as ProgramState;
  }
}

async function ask(path: "/start" | "/stop" | "/speech-model", body: object, signal?: AbortSignal): Promise<void> {
  const response = await fetch(ADDRESS + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal }).catch((error: unknown) => {
    throw error instanceof TypeError ? new Error("Calls for Mac does not answer. Open it from Applications.") : error;
  });
  if (!response.ok) throw new Error(((await response.json()) as { error: string }).error);
}

/** `ensure` makes the folder of a new call. The first time the program asks the user, and this waits for the user's answer. */
export async function startProgram(ensure: () => Promise<string>): Promise<void> {
  if (start !== null) return;
  const mine = (start = new AbortController());
  set({ ...now, starting: "" });
  try {
    const callId = await ensure();
    if (mine.signal.aborted) return;
    set({ ...now, starting: callId });
    await ask("/start", { callId }, mine.signal);
    void followProgram();
    await firstState(callId, mine.signal);
  } catch (error) {
    if (!mine.signal.aborted) throw error;
  } finally {
    if (start === mine) {
      start = null;
      if (now.starting !== null) set({ ...now, starting: null });
    }
    void followProgram();
  }
}

/** The program's word on this call takes over, so nothing flickers between. A program that ended at once never gives it. */
function firstState(callId: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      stop();
      clearTimeout(timer);
      resolve();
    };
    const look = () => (now.state?.callId === callId || signal.aborted) && done();
    const stop = watchProgram(look);
    const timer = setTimeout(done, TRY_AGAIN_MS * TRIES);
    look();
  });
}

/** Ends a recording, and a Start wherever it waits. */
export async function stopProgram(): Promise<void> {
  start?.abort();
  start = null;
  if (now.starting !== null) set({ ...now, starting: null });
  if (now.is === "absent") return;
  await ask("/stop", {}).catch((error: unknown) => {
    // A page that is not allowed yet has nothing to stop.
    if (now.is === "here") throw error;
  });
}

/** The choice belongs to this Mac, not to one BB. The program refuses it during a call. */
export const chooseSpeechModel = (name: string): Promise<void> => ask("/speech-model", { name });

/** From the first look on, this window follows the program on every screen, so its mark never shows a recording that has ended. It looks again each time the user comes back, for example after the user opened the program. */
export function lookForProgram(): void {
  const look = () => {
    if (document.visibilityState === "visible") void followProgram();
    else {
      // A browser opens only six connections to one address, for all its windows; a hidden one gives its own back.
      connection?.abort();
      connection = null;
    }
  };
  look();
  if (looking) return;
  looking = true;
  window.addEventListener("focus", look);
  document.addEventListener("visibilitychange", look);
}

/** The program is older than this page. A newer one works too. */
export function isOlder(version: string, than = PROGRAM_VERSION): boolean {
  const [a, b] = [version, than].map((v) => v.split(".").map(Number));
  const at = a!.findIndex((n, i) => n !== b![i]);
  return at >= 0 && a![at]! < b![at]!;
}
