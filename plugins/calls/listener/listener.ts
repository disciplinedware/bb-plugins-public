// The one listener of this browser window: it records the microphone and the shared sound of the call, turns phrases into
// text through the speech worker, and hands each line to the server. It lives outside every component, so a change of the
// tab or of the BB screen never stops a recording. Sound is held in memory only until it is text.
import { Phraser, join, type Phrase } from "./phraser";
import { canReadSound, readSound } from "./sound";
import type { FromSpeech, ModelName, SpeechOptions, ToSpeech } from "./speech-messages";

export type Speaker = "user" | "them";
export interface HeardLine {
  /** Number of the line within this time of listening, so a line sent twice is kept once. */
  id: number;
  speaker: Speaker;
  start: number;
  end: number;
  text: string;
  sttMs: number;
}

/** The server is there and says no; any other error means that no answer came. */
export class Refused extends Error {}

/** The server as the listener needs it; the page gives an implementation over BB's RPC. */
export interface ListenerServer {
  start: () => Promise<{ stretchId: string; callId: string }>;
  /** The answer says whether the line was kept: an echo of the other person is not. */
  line: (stretchId: string, line: HeardLine) => Promise<{ kept: boolean }>;
  /** Says the listener is alive; the answer says whether to go on, and if not, why. */
  beat: (stretchId: string, state: { callSound: boolean; model: string; waiting: number }) => Promise<{ go: boolean; reason?: string }>;
  end: (stretchId: string, reason: string) => Promise<void>;
  /** Ends the call from a page that is going away and can wait for no answer. */
  leave: (stretchId: string, reason: string) => void;
}

export interface ListenerOptions {
  workerUrl: string;
  speech: SpeechOptions;
  minLoudness: number;
  pauseMs: number;
  maxPhraseSeconds: number;
  minPhraseSeconds: number;
  /** Ask the browser for the sound of the call too, not only the microphone. */
  withCallSound: boolean;
  maxMinutes: number;
  /** The downloaded exact model must be ready for the first phrase within this time. */
  prepareSeconds: number;
  /** A speech model that nobody uses leaves the memory after this time; the next Start loads it from the browser's own copy. */
  freeModelMinutes: number;
  /** Time after Stop to turn the speech already heard into text. */
  stopSeconds: number;
  beatSeconds: number;
  /** A request without an answer for this long counts as failed and is tried again. */
  answerSeconds: number;
  /** Without an answer from the server for this long the listener stops by itself. */
  lostSeconds: number;
}

export interface ModelState {
  state: "none" | "loading" | "preparing" | "ready" | "failed";
  loadedBytes: number;
  totalBytes: number;
  prepareMs: number | null;
  message: string | null;
}

export type ModelOptions = Pick<ListenerOptions, "workerUrl" | "speech" | "prepareSeconds" | "freeModelMinutes">;

export interface ListenerState {
  /** The last time of listening of this window, as the server names it. */
  stretchId: string | null;
  phase: "idle" | "starting" | "listening" | "stopping";
  /** What a start waits for now; null: nothing. */
  asks: "call sound" | "microphone" | "server" | "program" | null;
  startedAt: number | null;
  /** The sound of the call is recorded too. */
  callSound: boolean;
  /** Why the call's sound is not heard, for the user. */
  callSoundProblem: string | null;
  models: Record<ModelName, ModelState>;
  /** The microphone or the browser gives no sound at the moment. */
  soundLost: boolean;
  /** Calls for Mac can tell the others apart no longer in this time of listening. */
  peopleLost: boolean;
  /** Words of the phrase each person is saying right now; they still change. */
  drafts: Record<Speaker, string>;
  /** The last lines of it in the order they are sent, so the page shows a line before the server has it. */
  lines: HeardLine[];
  /** Phrases heard and not yet turned into text. */
  waiting: number;
  /** Phrases the server has not taken for a while, of this recording and of earlier ones. They are lost when the window closes. */
  unsaved: number;
  unsavedWhy: string;
  error: string | null;
  /** Phrases of an earlier recording, or of the last one, that the server refused for good, with their words. It stays until the next Start. */
  undelivered: string | null;
}

const RATE = 16000;
const SOUND_LOST_SECONDS = 3;
const DRAFT_EVERY_SECONDS = 0.6;
/** Lines the page keeps after the server has them; the server's own list takes over at once. */
const LINES_KEPT = 40;
/** Longest piece of waiting phrases for one run; the quick model hears 30 s at most. */
const MOST_AT_ONCE_SECONDS = 28;
/** Longest sound that waits for a slow model, about 40 MB. */
const MOST_WAITING_SECONDS = 600;
/**
 * A model that loads and reports nothing for so long hangs. The downloads of the exact one end and try again by themselves, for
 * nine minutes at most; the library of the quick one does not.
 */
const SILENT_LOAD_SECONDS: Record<ModelName, number> = { quick: 90, exact: 600 };
/** Where the browser remembers which revision of the exact model it has. */
const DOWNLOADED = "calls-exact-model";
const NO_MODEL: ModelState = { state: "none", loadedBytes: 0, totalBytes: 0, prepareMs: null, message: null };
export const IDLE: ListenerState = {
  stretchId: null,
  phase: "idle", asks: null, startedAt: null, callSound: false, callSoundProblem: null,
  models: { quick: NO_MODEL, exact: NO_MODEL }, soundLost: false, peopleLost: false, drafts: { user: "", them: "" }, lines: [], waiting: 0, unsaved: 0, unsavedWhy: "", error: null, undelivered: null,
};
export const NO_CALL_SOUND = "Microphone only: the text does not show who speaks. In Chrome the others can be heard apart.";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const seconds = () => Date.now() / 1000;

interface Session {
  server: ListenerServer;
  options: ListenerOptions;
  callId: string;
  stretchId: string | null;
  tracks: MediaStreamTrack[];
  phrasers: Partial<Record<Speaker, Phraser>>;
  /** Start of the phrase each person is saying, as far as its draft goes; null: none. */
  drafting: Record<Speaker, number | null>;
  /** Seconds of that phrase in its last draft. */
  drafted: Record<Speaker, number>;
  /** Phrases without text yet, with their sound, in the order they were said. */
  phrases: Map<number, { speaker: Speaker; start: number; end: number; samples: Float32Array }>;
  nextId: number;
  /** Phrases that found no place in the queue of a slow model. */
  lost: number;
  unsent: HeardLine[];
  sending: boolean;
  /** Since when the server refuses the first unsent line or does not answer; null: lines go through. */
  unsentSince: number | null;
  /** The server's last answer was a no, with this reason. */
  refused: string | null;
  /** When a phrase last became text. */
  lastTextAt: number;
  /** When the microphone last gave sound. A silent shared tab is normal, a silent microphone is not. */
  lastSoundAt: number;
  /** Sound that came from the browser since the last heartbeat, against the time that passed; less means words are lost. */
  received: { since: number; seconds: Partial<Record<Speaker, number>> };
  timer: ReturnType<typeof setInterval> | null;
  lastBeatAt: number;
  lastAnswerAt: number;
  beating: boolean;
  stopping: boolean;
  /** Why it ended before listening began; null: it did not. */
  cancelled: string | null;
}

const BY_USER = "stopped by the user";

let state: ListenerState = IDLE;
let session: Session | null = null;
interface Recognizer {
  worker: Worker;
  ready: boolean;
  /** Phrases it works on, or a draft of the one being said; null: free. An answer that comes after its session ended is dropped: the next session counts phrases from 1 again. */
  work: { of: Session; ids: number[] } | { of: Session; draft: Speaker; start: number } | null;
  timer: ReturnType<typeof setTimeout> | null;
  fail: (text: string) => void;
}
let exactBreaks = 0;
const recognizers: Partial<Record<ModelName, Recognizer>> = {};
const watchers = new Set<() => void>();

function set(change: Partial<ListenerState>): void {
  state = { ...state, ...change };
  for (const watcher of watchers) watcher();
}

export const listenerState = (): ListenerState => state;
export function watchListener(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
}

function setModel(name: ModelName, change: Partial<ModelState>): void {
  set({ models: { ...state.models, [name]: { ...state.models[name], ...change } } });
}

/** Loads a speech model in a worker of its own; the browser keeps its files, so it downloads them again only when the browser had no room or dropped them. */
function load(name: ModelName, options: ModelOptions): void {
  if (recognizers[name] !== undefined) return;
  const worker = new Worker(options.workerUrl, { type: "module" });
  const recognizer: Recognizer = { worker, ready: false, work: null, timer: null, fail: (text) => failed(text) };
  recognizers[name] = recognizer;
  setModel(name, { ...NO_MODEL, state: "loading" });
  const failed = (text: string) => {
    if (recognizers[name] !== recognizer) return;
    // One that works at first and then breaks gets one more try; a third would only hold the text again.
    if (name === "exact" && recognizer.ready) exactBreaks += 1;
    drop(name);
    setModel(name, { state: "failed", message: text });
    // The quick one takes over, also when it had left; the phrases the failed one worked on go to it.
    if (name === "exact" && recognizers.quick === undefined && state.models.quick.state !== "failed") return load("quick", options);
    if (name === "quick" && state.models.exact.state === "none") load("exact", options);
    else if (recognizers.quick === undefined && recognizers.exact === undefined) void stopListening(`no speech model started: ${state.models.quick.message ?? text}`);
    recognizeNext();
  };
  const wait = (limit: number, what: string) => {
    if (recognizer.timer !== null) clearTimeout(recognizer.timer);
    recognizer.timer = setTimeout(() => failed(`${what} in ${limit} s`), limit * 1000);
  };
  wait(SILENT_LOAD_SECONDS[name], "nothing came of it");
  worker.onerror = (event) => failed(event.message || "the speech program did not start");
  worker.onmessage = ({ data }: MessageEvent<FromSpeech>) => {
    switch (data.type) {
      case "progress":
        wait(SILENT_LOAD_SECONDS[name], "nothing came of it");
        return setModel(name, { loadedBytes: data.loadedBytes, totalBytes: data.totalBytes });
      case "preparing":
        // A graphics chip can hang on the first run without an error.
        wait(name === "exact" ? options.prepareSeconds : SILENT_LOAD_SECONDS.quick, "it was not ready");
        return setModel(name, { state: "preparing" });
      case "ready":
        if (recognizer.timer !== null) clearTimeout(recognizer.timer);
        recognizer.ready = true;
        setModel(name, { state: "ready", prepareMs: data.prepareMs });
        // The exact model comes second, so the quick one has the whole line for its download.
        if (name === "quick" && exactBreaks < 2) load("exact", options);
        else localStorage.setItem(DOWNLOADED, options.speech.revision);
        return recognizeNext();
      case "load-failed":
        return failed(data.message);
      case "text":
      case "phrase-failed": {
        if (recognizer.timer !== null) clearTimeout(recognizer.timer);
        if (name === "exact" && data.type === "phrase-failed") return failed(data.message);
        const { work } = recognizer;
        recognizer.work = null;
        if (work !== null) work.of.lastTextAt = seconds();
        if (session === null || work?.of !== session) return recognizeNext();
        if ("draft" in work) {
          if (data.type === "text" && session.drafting[work.draft] === work.start) set({ drafts: { ...state.drafts, [work.draft]: data.text } });
        } else {
          const { phrases } = session;
          const said = work.ids.flatMap((id) => phrases.get(id) ?? []);
          for (const id of work.ids) phrases.delete(id);
          const { speaker, start } = said[0];
          const line = data.type === "text" && data.text !== "" ? { id: data.id, speaker, start, end: said[said.length - 1].end, text: data.text, sttMs: data.ms } : null;
          // The line takes the place of its draft in one step, so the words never leave the screen.
          set({
            waiting: session.phrases.size,
            error: data.type === "phrase-failed" ? `One phrase was lost: ${data.message}` : null,
            ...(session.drafting[speaker] === null ? { drafts: { ...state.drafts, [speaker]: "" } } : {}),
            ...(line === null ? {} : { lines: [...state.lines, line] }),
          });
          if (line !== null) {
            session.unsent.push(line);
            void sendLines(session);
          }
        }
        recognizeNext();
      }
    }
  };
  worker.postMessage({ type: "load", options: options.speech, model: name } satisfies ToSpeech);
}

function drop(name: ModelName): void {
  const recognizer = recognizers[name];
  if (recognizer === undefined) return;
  if (recognizer.timer !== null) clearTimeout(recognizer.timer);
  recognizer.worker.terminate();
  delete recognizers[name];
}

/**
 * Gives the oldest phrases to the best model that is ready; the quick model leaves once the exact one works.
 * Phrases of one person that wait together go as one piece, so a queue empties at once.
 */
function recognizeNext(): void {
  if (recognizers.exact?.ready && recognizers.quick !== undefined && recognizers.quick.work === null) drop("quick");
  const recognizer = recognizers.exact?.ready ? recognizers.exact : recognizers.quick;
  if (session === null || recognizer === undefined || !recognizer.ready || recognizer.work !== null) return;
  const taken = [recognizers.quick?.work, recognizers.exact?.work].flatMap((work) => (work != null && "ids" in work && work.of === session ? work.ids : []));
  const ids: number[] = [];
  const sound: Float32Array[] = [];
  let speaker: Speaker | null = null;
  let length = 0;
  for (const [id, phrase] of session.phrases) {
    if (taken.includes(id)) continue;
    if (speaker !== null && (phrase.speaker !== speaker || length + phrase.samples.length > MOST_AT_ONCE_SECONDS * RATE)) break;
    speaker = phrase.speaker;
    ids.push(id);
    sound.push(phrase.samples);
    length += phrase.samples.length;
  }
  if (ids.length > 0) {
    give(recognizer, { of: session, ids }, ids[0], join(sound));
  }
}

function give(recognizer: Recognizer, work: NonNullable<Recognizer["work"]>, id: number, samples: Float32Array): void {
  recognizer.work = work;
  recognizer.worker.postMessage({ type: "phrase", id, samples } satisfies ToSpeech);
  // A model can hang, for example the graphics chip after the computer slept. The exact one gets half the time Stop waits, so
  // the quick one still saves the last words. The quick one may be slow, but not so slow that its queue never ends.
  const { stopSeconds } = work.of.options;
  const limit = recognizer === recognizers.exact ? stopSeconds / 2 : 2 * stopSeconds;
  recognizer.timer = setTimeout(() => recognizer.fail(`it gave no text in ${limit} s`), limit * 1000);
}

/** While somebody still speaks, shows the words so far; only the exact model is fast enough for it. */
function draftNext(s: Session): void {
  const recognizer = recognizers.exact;
  if (recognizer === undefined || !recognizer.ready || recognizer.work !== null || s.phrases.size > 0) return;
  for (const speaker of ["them", "user"] as const) {
    const now = s.phrasers[speaker]?.current() ?? null;
    if (now === null) continue;
    if (s.drafting[speaker] !== now.start) {
      s.drafting[speaker] = now.start;
      s.drafted[speaker] = 0;
    }
    if (now.seconds - s.drafted[speaker] < DRAFT_EVERY_SECONDS) continue;
    s.drafted[speaker] = now.seconds;
    give(recognizer, { of: s, draft: speaker, start: now.start }, 0, now.samples());
    return;
  }
}

export const isPhone = () => /Mobi|Android|iPhone|iPad/.test(navigator.userAgent) || (navigator.userAgent.includes("Macintosh") && navigator.maxTouchPoints > 1);

let freeing: ReturnType<typeof setTimeout> | null = null;
/** A newer version of the plugin took over in this window. */
let replaced = false;
/** The models hold gigabytes. When no call is listened to, they leave after a while, or at once when this version is replaced. */
function rest(options: ModelOptions, loadedBefore = -1): void {
  if (freeing !== null) clearTimeout(freeing);
  freeing = setTimeout(() => {
    if (session !== null) return;
    // A download goes on as long as something comes, or a slow line would never finish it.
    const loaded = Object.values(state.models).reduce((sum, model) => sum + model.loadedBytes, 0);
    if (!replaced && loaded > loadedBefore && Object.values(recognizers).some((recognizer) => !recognizer.ready)) rest(options, loaded);
    else freeModels();
  }, replaced ? 0 : options.freeModelMinutes * 60_000);
}
function freeModels(): void {
  for (const name of ["quick", "exact"] as const) {
    drop(name);
    if (state.models[name].state !== "failed") setModel(name, NO_MODEL);
  }
}
/** BB calls the returned function before it puts a newer version in this window; a call that is listened to goes on until its Stop. */
export function enterWindow(): () => void {
  replaced = false;
  return () => {
    replaced = true;
    if (session === null) freeModels();
  };
}

/** Start gets one speech model: the exact one where this browser has it, else the quick one, which works while the exact one downloads. */
export function prepareModel(options: ModelOptions): void {
  if (isPhone() || (replaced && session === null)) return;
  rest(options);
  if (recognizers.quick !== undefined || recognizers.exact !== undefined) return;
  load(localStorage.getItem(DOWNLOADED) === options.speech.revision ? "exact" : "quick", options);
}

const canRecognize = () => recognizers.quick?.ready === true || recognizers.exact?.ready === true;

/** The server's answer, or an error when it does not come in time: a request can hang on a broken connection for ever. */
function answered<T>(s: Session, request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer from the server in ${s.options.answerSeconds} s`)), s.options.answerSeconds * 1000);
  });
  return Promise.race([request, late]).finally(() => clearTimeout(timer));
}

/** The recordings whose lines the server has not taken for a while. */
const late = new Set<Session>();
function countUnsaved(why = state.unsavedWhy): void {
  const unsaved = [...late].reduce((sum, s) => sum + s.unsent.length, 0);
  if (unsaved !== state.unsaved) set({ unsaved, unsavedWhy: why });
}

/** Sends the lines in order, one at a time. A line that did not go stays first and goes with the next try. */
async function sendLines(s: Session): Promise<void> {
  if (s.sending || s.stretchId === null) return;
  s.sending = true;
  try {
    while (s.unsent.length > 0) {
      const line = s.unsent[0];
      const { kept } = await answered(s, s.server.line(s.stretchId, line));
      s.unsent.shift();
      s.unsentSince = null;
      s.refused = null;
      if (s.unsent.length === 0) late.delete(s);
      countUnsaved();
      const lines = kept ? state.lines : state.lines.filter((l) => l !== line);
      if (session === s) set({ lines: lines.slice(-Math.max(LINES_KEPT, s.unsent.length)) });
    }
  } catch (error) {
    // The next heartbeat tries again; a server that stays away ends the recording.
    s.unsentSince ??= seconds();
    s.refused = error instanceof Refused ? error.message : null;
    if (seconds() - s.unsentSince >= s.options.answerSeconds) late.add(s);
    countUnsaved(message(error));
  } finally {
    s.sending = false;
  }
}

/**
 * What the server did not take before the recording ended, its end too, goes to it when it is back, as long as this window is
 * open. A server that is there and still says no after a while always will: the call may be deleted.
 */
async function sendLater(s: Session, stretchId: string, reason: string, why: string | null): Promise<void> {
  const began = seconds();
  for (let left = true; left; ) {
    await new Promise((resolve) => setTimeout(resolve, s.options.beatSeconds * 1000));
    await sendLines(s);
    const enough = seconds() - began > s.options.lostSeconds;
    if (s.unsent.length > 0 && s.refused !== null && enough) {
      const given = `BB did not take the last phrases of the call ${s.callId}: ${s.refused}. Copy them if you need them: ${s.unsent.map((line) => `"${line.text}"`).join(" ")}`;
      set({ undelivered: [state.undelivered, given].filter((part) => part !== null).join(" ") });
      s.unsent.length = 0;
      late.delete(s);
      countUnsaved();
    }
    left = s.unsent.length > 0 || (await answered(s, s.server.end(stretchId, reason)).then(() => false, (error: unknown) => !(enough && error instanceof Refused)));
  }
  if (session === null) set({ error: why });
}

/** For the server's log, in steps of 10 %, so it grows by a few lines per call. */
const modelsNow = () =>
  (["quick", "exact"] as const)
    .map((name) => {
      const m = state.models[name];
      const detail = m.state === "loading" && m.totalBytes > 0 ? ` ${Math.floor((m.loadedBytes / m.totalBytes) * 10) * 10}%` : m.state === "ready" ? ` in ${m.prepareMs} ms` : m.state === "failed" ? ` (${m.message})` : "";
      return `${name} ${m.state}${detail}`;
    })
    .join(", ")
    .slice(0, 200);

/** Share of each person's sound that came since the last heartbeat, in steps of 10 %, for the server's log. */
function soundShare(s: Session, now: number): string {
  const { since, seconds: heard } = s.received;
  s.received = { since: now, seconds: {} };
  const shares = (Object.keys(s.phrasers) as Speaker[]).map((speaker) => ({ speaker, share: (heard[speaker] ?? 0) / (now - since) }));
  if (shares.every(({ share }) => share > 0.95)) return "all sound";
  return `sound ${shares.map(({ speaker, share }) => `${speaker} ${Math.min(10, Math.round(share * 10)) * 10}%`).join(" ")}`;
}

/** Runs with each chunk of sound and by a timer: a hidden tab slows timers down, and a lost microphone gives no sound. */
function beat(s: Session): void {
  const t = seconds();
  if (state.phase === "listening") {
    const soundLost = t - s.lastSoundAt > SOUND_LOST_SECONDS;
    if (soundLost !== state.soundLost) set({ soundLost });
  }
  if (s.stretchId === null) return;
  if (state.startedAt !== null && t - state.startedAt > s.options.maxMinutes * 60) return void stopListening(`the limit of ${s.options.maxMinutes} minutes`);
  if (t - s.lastAnswerAt > s.options.lostSeconds) return void stopListening("the server did not answer");
  if (s.beating || t - s.lastBeatAt < s.options.beatSeconds) return;
  s.beating = true;
  s.lastBeatAt = t;
  answered(s, s.server.beat(s.stretchId, { callSound: state.callSound, model: `${modelsNow()}, ${soundShare(s, t)}`, waiting: s.phrases.size }))
    .then(({ go, reason }) => {
      s.lastAnswerAt = seconds();
      if (!go) void stopListening(reason);
      else void sendLines(s);
    }, () => undefined)
    .finally(() => {
      s.beating = false;
    });
}

function record(s: Session, stream: MediaStream, speaker: Speaker): void {
  const phraser = new Phraser(
    { sampleRate: RATE, minLoudness: s.options.minLoudness, pauseMs: s.options.pauseMs, maxPhraseSeconds: s.options.maxPhraseSeconds, minPhraseSeconds: s.options.minPhraseSeconds },
    (phrase: Phrase) => {
      s.drafting[speaker] = null;
      if ([...s.phrases.values()].reduce((sum, { samples }) => sum + samples.length, phrase.samples.length) > MOST_WAITING_SECONDS * RATE) {
        s.lost += 1;
        return set({ error: "Speech to text is too slow on this computer now: new phrases are lost." });
      }
      const id = s.nextId++;
      s.phrases.set(id, { speaker, start: phrase.start, end: phrase.end, samples: phrase.samples });
      set({ waiting: s.phrases.size });
      recognizeNext();
    },
  );
  s.phrasers[speaker] = phraser;
  void readSound(stream.getAudioTracks()[0], RATE, (chunk) => {
    if (s.stopping) return;
    const now = seconds();
    if (speaker === "user") s.lastSoundAt = now;
    s.received.seconds[speaker] = (s.received.seconds[speaker] ?? 0) + chunk.length / RATE;
    phraser.feed(chunk, now);
    draftNext(s);
    beat(s);
  }).catch((error: unknown) => void stopListening(`the sound cannot be read: ${message(error)}`));
}

/** Asks for the call's sound. Null: this browser has none to give, and the microphone alone is recorded. */
async function askCallSound(): Promise<{ stream: MediaStream | null; problem: string | null }> {
  if (typeof navigator.mediaDevices.getDisplayMedia !== "function") return { stream: null, problem: NO_CALL_SOUND };
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 1, width: 320 }, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      systemAudio: "include", selfBrowserSurface: "exclude",
    } as DisplayMediaStreamOptions);
    if (stream.getAudioTracks().length > 0) return { stream, problem: null };
    for (const track of stream.getTracks()) track.stop();
    return { stream: null, problem: "The tab has no sound. Press Stop, then Continue call, and share it with sound." };
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotAllowedError") throw new Error("Not started: no tab was chosen. Try again, or untick \"Record the others too\" in Settings.");
    return { stream: null, problem: NO_CALL_SOUND };
  }
}

/** Must be called from the user's click: a browser shares sound only then. */
export async function startListening(server: ListenerServer, options: ListenerOptions): Promise<void> {
  if (session !== null) return;
  const s: Session = {
    server, options, callId: "", stretchId: null, tracks: [], phrasers: {}, drafting: { user: null, them: null }, drafted: { user: 0, them: 0 }, phrases: new Map(), nextId: 1, lost: 0, unsent: [], sending: false, unsentSince: null, refused: null, lastTextAt: 0,
    lastSoundAt: seconds(), received: { since: seconds(), seconds: {} }, timer: null, lastBeatAt: 0, lastAnswerAt: seconds(), beating: false, stopping: false, cancelled: null,
  };
  const goOn = () => {
    if (s.cancelled !== null) throw new Error(s.cancelled);
  };
  session = s;
  set({ ...IDLE, models: state.models, unsaved: state.unsaved, unsavedWhy: state.unsavedWhy, phase: "starting" });
  try {
    if (navigator.mediaDevices === undefined) throw new Error("the browser gives sound only to a page opened over https");
    if (!canReadSound()) throw new Error("this browser cannot read the microphone; open BB in Chrome");
    if (options.withCallSound) set({ asks: "call sound" });
    const { stream: callSound, problem } = options.withCallSound ? await askCallSound() : { stream: null, problem: null };
    if (callSound !== null) s.tracks.push(...callSound.getTracks());
    goOn();
    // Without the call's own sound the microphone must hear the speakers, so nothing may filter them out.
    const filter = callSound !== null;
    set({ asks: "microphone" });
    const microphone = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: filter, noiseSuppression: filter, autoGainControl: true } });
    s.tracks.push(...microphone.getTracks());
    goOn();
    set({ asks: "server" });
    prepareModel(options);
    ({ stretchId: s.stretchId, callId: s.callId } = await server.start());
    goOn();
    set({ stretchId: s.stretchId });
    s.lastAnswerAt = seconds();
    for (const track of s.tracks.filter((t) => t.kind === "audio")) {
      track.onended = () => {
        if (s.stopping) return;
        if (microphone.getTracks().includes(track)) void stopListening("the microphone was taken away");
        else {
          // The words said just before the end become a line now, not at Stop.
          s.phrasers.them?.flush();
          delete s.phrasers.them;
          set({ callSound: false, callSoundProblem: "The others are not heard any more. Press Stop, then Continue call." });
        }
      };
    }
    record(s, microphone, "user");
    if (callSound !== null) record(s, callSound, "them");
    s.lastSoundAt = seconds();
    s.received = { since: seconds(), seconds: {} };
    s.timer = setInterval(() => beat(s), 1000);
    set({ phase: "listening", asks: null, startedAt: seconds(), callSound: callSound !== null, callSoundProblem: problem });
  } catch (error) {
    release(s);
    const byUser = s.cancelled === BY_USER;
    if (s.stretchId !== null) await server.end(s.stretchId, byUser ? BY_USER : `the recording did not start: ${message(error)}`).catch(() => undefined);
    // After Stop another start may already run here.
    if (session !== s) return;
    session = null;
    rest(options);
    set({ phase: "idle", asks: null, error: message(error) });
  }
}

function release(s: Session): void {
  s.stopping = true;
  if (s.timer !== null) clearInterval(s.timer);
  for (const track of s.tracks) track.stop();
}

/** Stops recording at once, then turns what was already heard into text and tells the server. */
export async function stopListening(reason = BY_USER): Promise<void> {
  const s = session;
  if (s === null || s.stopping) return;
  if (state.phase === "starting") {
    // The browser's own window or a slow server can hold the start for minutes, so Stop does not wait for them; startListening frees what still comes.
    s.cancelled = reason;
    release(s);
    session = null;
    rest(s.options);
    set({ phase: "idle", asks: null, error: reason === BY_USER ? null : reason });
    return;
  }
  if (s.stretchId === null) return;
  for (const phraser of Object.values(s.phrasers)) phraser.flush();
  release(s);
  set({ phase: "stopping", callSound: false });
  // As long as text still comes, a slow computer may finish its queue.
  s.lastTextAt = seconds();
  while (seconds() - s.lastTextAt < s.options.stopSeconds && ((s.phrases.size > 0 && (recognizers.quick ?? recognizers.exact) !== undefined) || s.unsent.length > 0)) {
    await sendLines(s);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const lost = s.lost + s.phrases.size;
  // A model that still works on one of them holds this session, so its sound goes now.
  s.phrases.clear();
  const { stretchId } = s;
  const failure = await answered(s, s.server.end(stretchId, reason)).then(() => null, message);
  session = null;
  rest(s.options);
  const why = [
    reason === BY_USER ? "" : `Listening stopped: ${reason}.`,
    lost > 0 ? `${canRecognize() ? "" : "The speech model was not ready. "}Phrases lost: ${lost}.` : "",
  ].filter((part) => part !== "").join(" ") || null;
  set({ phase: "idle", startedAt: null, waiting: 0, drafts: IDLE.drafts, error: why ?? (failure === null ? null : "BB does not answer. Keep this window open.") });
  if (s.unsent.length > 0) late.add(s);
  countUnsaved();
  if (s.unsent.length > 0 || failure !== null) void sendLater(s, stretchId, reason, why);
}

// A closed or reloaded page takes the recording with it: the server hears the reason at once instead of waiting for silence.
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    if (session?.stretchId != null) session.server.leave(session.stretchId, "the BB page was closed or reloaded");
  });
  // The browser then asks if the window may close.
  window.addEventListener("beforeunload", (event) => {
    if (session !== null || state.unsaved > 0) event.preventDefault();
  });
}
