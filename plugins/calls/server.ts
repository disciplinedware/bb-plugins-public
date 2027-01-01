// The server part of Calls. The page listens (listener/) and sends lines of text; this part writes them into the call's folder
// (store.ts), wakes the call's agent (a BB thread) on a trigger, and gives the agent the tools that change the files.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { heardSchema, rpcContract, type CallRow, type Heard } from "./contract";
import { entryRow, formatOutline, isSpeech, readStamp, isTimeName, namedTitle, readOutline, readPlanText, setDone, setGoal, setItems, setTitle, stamp, stepOf, stepText, weekdayStamp, typedItems, type CallResult, type Entry } from "./core/files";
import { formatItems, formatLines, hasAddress, HINT_KINDS, HINT_LABELS, IMPORTANCES, cooled, hintColumns, MOMENTS, openHints, URGENT, isEcho, measured, ONE_MICROPHONE, openItems, piecesOf, refuseHint, reminderDue, triggerFor, whoMark, withLabel, type Hint, type Line, type LinePart, type Piece, type Trigger } from "./core/model";
import { callLines, dataBlock, firstMessage, hintNowMessage, lateAnswer, lateMessage, linesMessage, missedLines, rulesMessage, messageParts, newestLinesMessage, prepareRules, SILENT, startMessage, stopMessage, type State } from "./core/rules";
import { CHANGED, TALKED } from "./core/shown";
import { openAfterStop } from "./after-stop";
import { openFeed } from "./feed";
import { withoutAddresses } from "./filter/plain.mjs";
import { NOTES, openSources, runProgram, type Run } from "./sources";
import { AGENT_LIMITS_FILE, openStore, type CallFiles } from "./store";
import { macProgram } from "./mac-program";
import MAC_RELEASE from "./mac/release.json";
import { runNotify } from "./notify";

/** BB's own provider of Claude Code, and the variable that names the program it starts. */
const CLAUDE_CODE = { provider: "claude-code", variable: "BB_CLAUDE_CODE_EXECUTABLE" };
const LINE_IDS_KEPT = 100;
/** Ended stretches whose reason a late page may still ask for. */
const ENDED_KEPT = 20;
const TICK_MS = 2000;
/** The agent rewrites only the end of the outline, so it is told only the last rows. */
const OUTLINE_ROWS_TOLD = 40;
/** The most open hints one message tells the agent of. */
const HINTS_TOLD = 12;
/** The most earlier lines one message tells the speaker of; the whole text is in call_transcript. */
const LABELLED_AT_ONCE = 40;
/** The most ids one thread list takes. */
const THREADS_AT_ONCE = 200;
/** The speech program and the ONNX runtime the page loads; nothing else of the plugin's folder is served. */
const RUNTIME_FILES = ["ort-wasm-simd-threaded.asyncify.mjs", "ort-wasm-simd-threaded.asyncify.wasm"];

/** One time of listening, from Start to Stop. A call has as many as the user wants. */
interface Stretch {
  stretchId: string;
  callId: string;
  startedAt: number;
  lines: Line[];
  /** Lines the agent did not get yet. */
  waiting: Line[];
  /** Lines the agent got before it was known who said them. */
  labelled: Line[];
  /** At Start the agent lacked words of the earlier talk. */
  behind: boolean;
  lastSendAt: number;
  sendTimes: number[];
  sending: boolean;
  lastLineAt: number;
  lastReminderAt: number;
  /** When the agent last wrote the outline; before the first time: when listening started. */
  lastOutlineAt: number;
  /** From a turn woken by a question or Hint now until its first hint, that hint passes the least time between hints: after Hint now any, after a question only one the user needs now. */
  gapExemption: "any" | "now" | null;
  /** The end in progress: every caller of endStretch waits for this one. */
  ending?: Promise<void>;
  /** The last line ids of the listening page. They can come out of order: two speech models work side by side for a while. */
  lineIds: number[];
  /** The first time of listening in this call. */
  first: boolean;
  /** The agent knows of this time of listening; until then the lines wait. */
  agentReady: boolean;
  agentOpening: Promise<void> | null;
  /** Why the agent does not answer, for the page. */
  agentProblem: string | null;
  agentTriedAt: number;
  /** The sound of the call is not heard now: "user" lines can be other people. */
  oneMicrophone: boolean;
  /** What the page records, and where its speech model runs, for the log. */
  listener: string;
  /** When the listening page was last heard of. */
  lastBeatAt: number;
  /** A page lost the program that listens; the next heartbeat proves it wrong. */
  doubted: boolean;
  /** The user pressed Stop: the page learns it with its next heartbeat. */
  stopRequested: boolean;
}

/** What the call's agent can do; core/agent-limits.json names the same ones. */
const CALL_TOOLS = ["show_hint", "sort_hints", "write_outline", "mark_topic", "set_plan", "name_call", "name_person", "set_next_steps", "write_result", "search_sources", "read_source", "read_skill", "look_up", "read_material", "call_transcript"];
/** BB never changes the tools of a chat, so a chat that began with others is left. With new fields of a tool, name one here. */
const toolsNow = [...CALL_TOOLS, "transcriptHash"].join(" ");
/** The chats of a call. `rules`: which rules the call's agent has. `tools`: the tools its chat began with; BB never changes them in a chat. `passedOn`: the last message typed to the call's agent that the preparing agent has. `transcriptHash`: after-stop.ts. `archived` is for a call without a chat; one with a chat has BB's own archive. */
const chatsSchema = z.object({ threadId: z.string().optional(), prepareId: z.string().optional(), passedOn: z.string().optional(), transcriptHash: z.string().optional(), rules: z.string().optional(), tools: z.string().optional(), archived: z.boolean().optional(), earlier: z.array(z.string()).optional() });
type Chats = z.infer<typeof chatsSchema>;
const timesSchema = z.array(z.object({ stretchId: z.string(), callId: z.string(), startedAt: z.number(), reason: z.string().optional() }));
/** call: hears strangers, has only this plugin's tools: it reads the user's own things and can send nothing. prepare: an ordinary agent of the user with the user's calendar, notes, mail and the web; it never gets a word of the call. */
type Role = "call" | "prepare";

// The built server part runs from dist/, the tests from the plugin's folder itself.
const here = dirname(fileURLToPath(import.meta.url));
const pluginFolder = [here, dirname(here)].find((dir) => existsSync(join(dir, "speech", "worker.js"))) ?? here;
const expandHome = (path: string) => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
const answer = (value: string, isError = false) => ({ content: [{ type: "text" as const, text: value }], isError });
const entryOf = ({ speaker, start, text, person }: Piece): Entry => ({ who: speaker, ...(person === undefined ? {} : { person }), at: start, text });
const entriesOf = (line: Line): Entry[] => piecesOf(line).map(entryOf);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What the plugin needs from outside BB: a replay test gives its own message sender and its own programs. */
export interface CallsDeps {
  tell: (command: string, text: string, seconds: number) => Promise<void>;
  run: Run;
  /** Where each running output filter leaves its process number, and the downloaded Calls for Mac stands. */
  stateFolder: string;
}

/** Why a time of listening ended: the user started the next one. */
const NEXT_CALL = "listening started again";
const RESTARTED = "the BB server restarted";

export default calls({ tell: runNotify, run: runProgram, stateFolder: join(homedir(), ".cache", "bb-plugin-calls") });

export function calls(deps: CallsDeps) {
  return (bb: BbPluginApi) => plugin(bb, deps);
}

async function plugin(bb: BbPluginApi, deps: CallsDeps) {
  const settings = bb.settings.define({
    projectId: { type: "string", label: "Project of the call chats (bb project list); empty: the plugin makes the project Calls for the calls folder", default: "" },
    section: { type: "string", label: "Section of the thread list for the call chats", default: "Calls" },
    provider: { type: "string", label: "BB provider that runs both agents: claude-code, or another one that starts Claude Code", default: CLAUDE_CODE.provider },
    providerVariable: { type: "string", label: "The variable that provider reads the path of its program from: there the plugin puts its output filter (takes effect at a reload)", default: CLAUDE_CODE.variable },
    providerProgram: { type: "string", label: "The program that provider starts; empty: Claude Code as BB finds it", default: "" },
    aboutUser: { type: "string", label: "What both agents should know about you, such as your work and the terms you need no help with", default: "" },
    model: { type: "string", label: "Model of the call agent", default: "claude-sonnet-5-6" },
    reasoningLevel: { type: "string", label: "Reasoning level of the call agent", default: "low" },
    profile: { type: "string", label: "Profile of the call agent, for a provider that has profiles; empty: none", default: "" },
    prepareProjectId: { type: "string", label: "Project whose folder the preparing agent starts in: the user's own rules, skills and connectors (bb project list); empty: a folder of its own that holds no call", default: "" },
    prepareModel: { type: "string", label: "Model of the preparing agent", default: "claude-opus-5-6" },
    prepareReasoningLevel: { type: "string", label: "Reasoning level of the preparing agent", default: "medium" },
    prepareProfile: { type: "string", label: "Profile of the preparing agent, for a provider that has profiles; empty: none", default: "" },
    sttModel: { type: "string", label: "Speech-to-text model that runs in the page: NVIDIA Parakeet TDT as ONNX files (Hugging Face)", default: "istupakov/parakeet-tdt-0.6b-v3-onnx" },
    sttRevision: { type: "string", label: "Exact revision of that model", default: "14bad591109f9512ad41f964d38c55b3c5d4a67e" },
    processorModel: { type: "string", label: "Smaller speech-to-text model for a computer whose graphics chip cannot run the first one", default: "onnx-community/whisper-base" },
    processorRevision: { type: "string", label: "Exact revision of the smaller model", default: "27a07b4b52b3a4c5886134bb4320e93e1a4bbc7c" },
    prepareSeconds: { type: "number", label: "Time for the graphics chip to get ready before the smaller model takes over, s", default: 45 },
    encoderPrecision: { type: "string", label: "Precision of the model's encoder on the graphics chip (fp16, int8)", default: "fp16" },
    decoderPrecision: { type: "string", label: "Precision of the model's decoder on the processor (int8, fp16)", default: "int8" },
    languages: { type: "string", label: "Languages of the smaller model, Whisper codes with commas (en,de); empty: the languages of your browser. The first model hears the language itself", default: "" },
    minRms: { type: "number", label: "Loudness that counts as speech (RMS of 16-bit samples)", default: 300 },
    pauseMs: { type: "number", label: "Pause that ends a phrase, ms", default: 700 },
    maxPhraseSeconds: { type: "number", label: "Longest phrase before a cut, s", default: 15 },
    minPhraseSeconds: { type: "number", label: "Shortest phrase kept, s", default: 0.3 },
    beatSeconds: { type: "number", label: "The listening page reports this often, s", default: 5 },
    answerSeconds: { type: "number", label: "The listening page waits this long for one answer of the server, then tries again, s", default: 10 },
    lostSeconds: { type: "number", label: "The page stops recording, and the server ends listening, after this long without each other, s", default: 180 },
    heartbeatSeconds: { type: "number", label: "Send new lines at least this often, s", default: 30 },
    maxTurnsPerHour: { type: "number", label: "Most agent turns per hour of listening", default: 240 },
    minTurnGapSeconds: { type: "number", label: "Least time between two agent turns when the other person asks, objects or says a whole thought, s", default: 5 },
    talkPauseSeconds: { type: "number", label: "Send the last lines when nobody speaks for this long, s", default: 6 },
    nowHintSeconds: { type: "number", label: "A hint for this moment counts as an ordinary one after this time, s", default: 90 },
    minHintGapSeconds: { type: "number", label: "Least time between two hints when the new one is needed now, s", default: 10 },
    calmHintGapSeconds: { type: "number", label: "Least time before a hint that can wait, s", default: 30 },
    outlineDueSeconds: { type: "number", label: "The agent brings the outline of the talk up to date about this often, s", default: 45 },
    maxOutlineRows: { type: "number", label: "Most rows in the outline of a call", default: 400 },
    planDueSeconds: { type: "number", label: "Without a call plan the agent writes one after this long, s", default: 45 },
    maxHintWords: { type: "number", label: "Most words in a hint", default: 12 },
    largeHints: { type: "number", label: "So many of the most important hints stand large on top; the agent keeps about that many good ones", default: 3 },
    maxContextCharacters: { type: "number", label: "Most characters of materials or of the call's text in one message or answer to the agent", default: 60000 },
    echoWindowSeconds: { type: "number", label: "A microphone phrase this close to the same words from the call is an echo, s", default: 2 },
    silenceStopMinutes: { type: "number", label: "Stop listening after this many minutes with no speech", default: 15 },
    maxCallMinutes: { type: "number", label: "The page stops recording by itself after this many minutes", default: 180 },
    speechThreads: { type: "number", label: "Processor cores the Mac program uses at once for speech to text", default: 4 },
    voiceThreads: { type: "number", label: "Processor cores the Mac program uses at once to tell people apart; 0: it does not", default: 2 },
    freeModelMinutes: { type: "number", label: "The speech model leaves the memory of a window that listens to no call after this time, min", default: 10 },
    stopSeconds: { type: "number", label: "Time the page gets after Stop to turn the last words into text, s", default: 30 },
    maxTopics: { type: "number", label: "Most topics in a call plan", default: 10 },
    reminderMinutes: { type: "number", label: "Remind the topics not yet discussed every this many minutes; 0: never", default: 10 },
    notify: { type: "boolean", label: "Give hints, ticks and reminders to notifyCommand too", default: false },
    notifyCommand: { type: "string", label: "Program that gets each such message on its standard input, for example a script that sends it to your phone; its arguments follow after spaces", default: "" },
    agentAgainSeconds: { type: "number", label: "Time before the next try when the agent did not start, s", default: 20 },
    agentAgainTimes: { type: "number", label: "Tries to send the last words of a call again; each waits twice as long", default: 8 },
    notifySeconds: { type: "number", label: "Longest time notifyCommand may take for one message, s", default: 30 },
    hintNowMinutes: { type: "number", label: "Hint now sends the last minutes", default: 2 },
    timeZone: { type: "string", label: "Time zone of the text of the calls and of the agents' clock, for example Europe/Berlin; empty: the one of the BB server", default: "" },
    notesFolder: { type: "string", label: "Folder of prep notes on the BB server; empty: no notes", default: "" },
    sourceNotes: { type: "string", label: "The user's notes (Markdown) the call agent may search and read; empty: none", default: "" },
    sourceSkills: { type: "string", label: "The user's skills, one folder with a SKILL.md each, that the call agent may read; empty: none", default: "~/.claude/skills" },
    sourceProgram: { type: "string", label: "Your own program that searches and reads other places, such as a calendar, mail or a CRM (README, Your own things); empty: none", default: "" },
    sourcePlaces: { type: "string", label: "The places sourceProgram can search, with commas: calendar, mail, crm", default: "" },
    sourceSeconds: { type: "number", label: "Longest wait for one answer of a source, s; a slow source is left out, because hints wait for it", default: 8 },
    sourceFound: { type: "number", label: "Most results of one source in a search", default: 8 },
    sourceCharacters: { type: "number", label: "Most characters of one answer of a source", default: 20000 },
    callsFolder: { type: "string", label: "Folder on the BB server with one folder per call (takes effect at a reload)", default: "~/Calls" },
  });
  let s = await settings.get();
  // Chats, the call that runs and what the agents have seen belong to the calls of one folder, so it stays until the plugin starts again.
  const { callsFolder } = s;
  const callsRoot = expandHome(callsFolder);
  const zone = () => s.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const store = openStore(() => ({ root: callsRoot, zone: zone() }));
  const feed = openFeed(bb, bb.pluginId);
  const namesIn = (list: string) => list.split(",").map((name) => name.trim()).filter((name) => name !== "");
  const sources = openSources(() => ({
    notesRoot: expandHome(s.sourceNotes), skillsRoot: expandHome(s.sourceSkills), program: expandHome(s.sourceProgram), places: namesIn(s.sourcePlaces),
    seconds: s.sourceSeconds, found: s.sourceFound, characters: s.sourceCharacters,
  }), deps.run);
  /** The numbers and places the agent's rules name. */
  const limits = () => ({ ...s, places: sources.places() });
  const now = () => Date.now() / 1000;
  const loadedAt = Date.now();
  const changed = () => void bb.realtime.publish(CHANGED, { at: Date.now() });
  const warn = (what: string) => (error: unknown) => bb.log.warn(`${what}: ${message(error)}`);

  // Beside its start: BB runs the hooks registered so far also when the rest of the start fails.
  bb.onDispose(store.watch(changed, warn("watching the calls folder failed")));
  settings.onChange((next) => {
    s = next;
  });

  /** A stored value that does not fit its schema is dropped with a log line, never served. */
  async function stored<T>(key: string, schema: z.ZodType<T>, empty: T): Promise<T> {
    const value = await bb.storage.kv.get<unknown>(key);
    if (value === undefined || value === null) return empty;
    const checked = schema.safeParse(value);
    if (checked.success) return checked.data;
    bb.log.warn(`stored "${key}" does not fit the current schema and is dropped: ${checked.error.issues[0]?.message ?? "unknown"}`);
    return empty;
  }
  const chatsKey = `chats ${callsRoot}`;
  const chats = await stored<Record<string, Chats>>(chatsKey, z.record(z.string(), chatsSchema), {});
  /** The last times of listening; one without a `reason` runs. A call belongs to its folder: after a change of `callsFolder` the same id can name another call. */
  const listeningKey = `listening ${callsRoot}`;
  /** Proves to the hook in core/agent-limits.json that a message came through the output filter. It lasts, so an agent that runs keeps it over a reload. */
  const stampKey = (await stored("filter key", z.string().min(32).nullable(), null)) ?? randomBytes(24).toString("hex");
  await bb.storage.kv.set("filter key", stampKey);
  let heard = await stored<Heard>("heard", heardSchema, {});
  let stretch: Stretch | null = null;
  /** Times of listening that are over, by stretch id. */
  const ended = new Map<string, { reason: string; callId: string; startedAt: number; lineIds: number[]; lines: Line[] }>();
  /** The state each chat last saw, by role and call; a changed one goes along with the next message. */
  const seenKey = (id: string, role: Role) => `${role} ${id}`;
  const seenState = new Map<string, State>();

  /** In BB's store, so a line that comes after a restart still finds its call. */
  const saveTimes = (running?: Stretch): Promise<void> => bb.storage.kv.set(listeningKey, [
    ...[...ended].map(([stretchId, { callId, startedAt, reason }]) => ({ stretchId, callId, startedAt, reason })),
    ...(running === undefined ? [] : [{ stretchId: running.stretchId, callId: running.callId, startedAt: running.startedAt }]),
  ]);
  async function setChats(id: string, change: Partial<Chats>): Promise<void> {
    chats[id] = { ...chats[id], ...change };
    await bb.storage.kv.set(chatsKey, chats);
    changed();
  }
  const afterStop = openAfterStop({
    speechHash: store.speechHash,
    isListening: (id) => stretch?.callId === id,
    isArchived,
    givenHash: (id) => chats[id]?.transcriptHash,
    saveGivenHash: (id, transcriptHash) => setChats(id, { transcriptHash }),
    sendEnd: async (id) => {
      let hash = "";
      await postWithState(id, (state) => {
        hash = store.speechHash(id);
        return lateMessage(endOfCall(id), hash, state);
      });
      return hash;
    },
    again: () => ({ seconds: s.agentAgainSeconds, times: s.agentAgainTimes }),
    warn,
  });
  bb.onDispose(afterStop.dispose);
  /** The call and the role of a chat; undefined: not a chat of a call. */
  function chatOf(threadId: string): { id: string; role: Role } | undefined {
    for (const [id, chat] of Object.entries(chats)) {
      if (chat.threadId === threadId) return { id, role: "call" };
      if (chat.prepareId === threadId) return { id, role: "prepare" };
    }
    return undefined;
  }

  // One message at a time, in order; a failed one is logged and never holds up a hint.
  let messages = Promise.resolve();
  function tell(text: string): void {
    if (!s.notify || s.notifyCommand === "") return;
    messages = messages.then(() => deps.tell(s.notifyCommand, hasAddress(text) ? withoutAddresses(text).replaceAll(".", " ") : text, s.notifySeconds)).catch(warn("a message was not sent"));
  }

  // --- what the agent gets

  const hintRows = (hints: readonly Hint[]) => openHints(hints).slice(0, HINTS_TOLD).map((hint) => `${hint.number}. ${hint.importance}, ${hint.kind}${hint.liked ? ", the user likes it" : ""}: ${hint.text}`).join("\n");
  /** The open hints, and what the user did with the last ones, so the agent learns what helps the user. */
  const hintsNow = ({ hintList }: CallFiles) => {
    const { used, disliked } = hintColumns(hintList);
    const last = (hints: readonly Hint[], what: string) => hints.slice(0, 5).map((h) => `${what}: ${h.text}`);
    return [hintRows(hintList), ...last(used, "The user used"), ...last([...disliked].sort((a, b) => b.number - a.number), "The user dislikes")].filter((row) => row !== "").join("\n");
  };
  const peopleList = ({ people, voices }: CallFiles) => voices.map((person) => {
    const known = people.find((p) => p.person === person);
    return `them ${person}: ${known === undefined ? "no name yet" : `${known.name}${known.by === "user" ? " (the user's own name for this person)" : ""}`}`;
  }).join("\n");
  const resultText = (result: CallFiles["result"]) => (result === null ? "" : [...result.takeaways.map((row) => `- ${row}`), ...(result.message === "" ? [] : [`Message to them:\n${result.message}`])].join("\n"));
  function stateOf(call: CallFiles): State {
    return {
      title: call.title, stage: stretch?.callId === call.callId ? "listening" : store.isStarted(call.callId) ? "paused or over" : "before the call", goal: call.plan.goal ?? "",
      topics: formatItems(call.plan.topics), hints: hintsNow(call), nextSteps: formatItems(call.nextSteps), result: resultText(call.result), outline: formatOutline(call.outline, Math.max(0, call.outline.length - OUTLINE_ROWS_TOLD)),
      materials: call.materialList.map((m) => `${m.path} - ${m.name}`).join("\n"), people: peopleList(call),
    };
  }
  /** The state for the next message, when the agent has not seen it yet. */
  function newState(id: string): State | null {
    const state = stateOf(store.files(id));
    return JSON.stringify(seenState.get(seenKey(id, "call"))) === JSON.stringify(state) ? null : state;
  }
  const saw = (id: string, state: State, role: Role = "call"): void => void seenState.set(seenKey(id, role), state);

  const cut = (text: string, keep: "start" | "end") =>
    text.length <= s.maxContextCharacters ? text
      : keep === "start" ? `${text.slice(0, s.maxContextCharacters)}\n(The rest is cut.)` : `(The older part is cut.)\n${text.slice(-s.maxContextCharacters)}`;
  const allMaterials = (id: string): string =>
    cut(withoutAddresses(store.files(id).materialList.map((m) => `=== ${m.path}\n${store.material(id, m.path).trim()}`).join("\n\n")), "start");
  const dayTime = (at: number) => stamp(at, zone()).slice(11);
  /** The text of the call as the agent reads it, a heading with the day before each time of listening. */
  const callText = (entries: readonly Entry[]): string =>
    entries.map((e) => (e.who === "start" ? `Listening from ${stamp(e.at, zone())}` : `[${dayTime(e.at)} ${whoMark(e.who, e.person)}] ${e.text}`)).join("\n");

  // --- the output filter: between the call's agent and BB, outside the model

  const filterFile = (threadId: string) => join(deps.stateFolder, threadId.replace(/[^\w-]/gu, ""));
  const filtered = s.provider;
  bb.providers.experimental_contributeEnv(filtered, async ({ threadId }) => {
    // The metadata stands from the chat's first moment; `chats` knows it only after the start.
    if (threadId === null || (await bb.sdk.threads.getPluginMetadata({ threadId }))?.role !== "call") return [];
    mkdirSync(dirname(filterFile(threadId)), { recursive: true, mode: 0o700 });
    const reason = "The answers of a call's agent pass a filter that lets no web address and no picture through";
    return [
      { name: s.providerVariable, value: join(pluginFolder, "filter", "output-filter.mjs"), reason, recordValue: true },
      { name: "CALLS_AGENT", value: expandHome(s.providerProgram) || process.env[s.providerVariable]?.trim() || "claude", reason, recordValue: true },
      { name: "CALLS_FILTER_FILE", value: filterFile(threadId), reason, recordValue: true },
      { name: "CALLS_FILTER_KEY", value: stampKey, reason },
    ];
  });
  /** Said when Claude Code refused a message because the filter did not run; the agent then has nothing of the call. */
  const NO_FILTER = `the agent gets nothing of this call, because BB started it without the output filter of Calls. Another plugin may set ${s.providerVariable} too`;
  /** The filter of this chat runs now. */
  function isFiltered(threadId: string): boolean {
    const start = `${basename(filterFile(threadId))}.`;
    const runs = (pid: number) => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    return existsSync(deps.stateFolder) && readdirSync(deps.stateFolder).some((name) => name.startsWith(start) && runs(Number(name.slice(start.length))));
  }

  // --- the chats

  let making: Promise<{ projectId: string; hostId: string; path: string }> | null = null;
  /** The project of the calls folder on the machine of the BB server; made at its first use. */
  function ownProject(): Promise<{ projectId: string; hostId: string; path: string }> {
    making ??= (async () => {
      mkdirSync(callsRoot, { recursive: true, mode: 0o700 });
      const path = realpathSync(callsRoot);
      const { primaryHostId: hostId } = await bb.sdk.system.config();
      if (hostId === null) throw new Error("BB has no machine for the agents: connect the computer of the BB server as a machine");
      const known = (await bb.sdk.projects.list()).find((project) => project.sources.some((source) => source.hostId === hostId && source.path === path));
      const { id } = known ?? (await bb.sdk.projects.create({ name: "Calls", source: { type: "local_path", hostId, path } }));
      return { projectId: id, hostId, path };
    })().finally(() => {
      making = null;
    });
    return making;
  }
  /**
   * The start folder of a preparing agent that got no project of the user. It is an agent with the user's own tools, so it does
   * not begin among the texts of the calls, and Claude Code refuses it to read them.
   */
  function prepareFolder(): string {
    const folder = join(deps.stateFolder, "prepare");
    const file = join(folder, AGENT_LIMITS_FILE);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const calls = [...new Set([callsRoot, realpathSync(callsRoot)])];
    writeFileSync(file, `${JSON.stringify({ permissions: { deny: calls.flatMap((path) => [`Read(/${path}/**)`, `Edit(/${path}/**)`]) } }, null, 2)}\n`, { mode: 0o600 });
    return folder;
  }
  /** Where a project lives: the machine and its folder there. */
  async function placeOf(setting: "projectId" | "prepareProjectId"): Promise<{ projectId: string; hostId: string; path: string }> {
    const projectId = s[setting];
    if (projectId === "") return setting === "projectId" ? ownProject() : { ...(await placeOf("projectId")), path: prepareFolder() };
    const { sources } = await bb.sdk.projects.get({ projectId });
    const source = sources.find((one) => one.isDefault) ?? sources[0];
    if (source === undefined) throw new Error(`the project of the plugin setting "${setting}" has no folder on a machine`);
    return { projectId, hostId: source.hostId, path: source.path };
  }
  async function sectionId(): Promise<string | undefined> {
    if (s.section === "") return undefined;
    const known = (await bb.sdk.threadSections.list()).find((section) => section.name === s.section);
    return (known ?? (await bb.sdk.threadSections.create({ name: s.section }))).id;
  }

  /** The first message of a chat, with the state it tells: an edit that comes later is news to the agent. */
  interface First {
    parts: string[];
    state?: State;
  }
  /** During a call its chats leave BB's sidebar, so private notes do not show on a shared screen. The page and the menu of Calls for Mac show that it listens. */
  const visibilityOf = (id: string) => (stretch?.callId === id ? "hidden" as const : "visible" as const);
  async function showOrHideChats(id: string): Promise<void> {
    const { threadId, prepareId, earlier = [] } = chats[id] ?? {};
    for (const chat of [threadId, prepareId, ...earlier]) if (chat !== undefined) await bb.sdk.threads.update({ threadId: chat, visibility: visibilityOf(id) }).catch(warn(`the chat ${chat} was not shown or hidden`));
  }
  // One new chat of a call at a time, so two messages sent together do not make two chats.
  const opening = new Map<string, Promise<string>>();
  /** The chat of the call, out of the archive; a deleted one or a missing one is made anew with `first` as its first message. */
  function openChat(id: string, role: Role, first: () => First): Promise<string> {
    const key = `${role} ${id}`;
    const running = opening.get(key) ?? openOneChat(id, role, first).finally(() => opening.delete(key));
    opening.set(key, running);
    return running;
  }
  async function openOneChat(id: string, role: Role, first: () => First): Promise<string> {
    if (role === "call") {
      // Without the filter a picture in the agent's text could carry private words out, so an unknown provider gets no chat.
      if (s.provider !== filtered) throw new Error("the provider was changed: reload the plugin, so its output filter follows");
      if (s.provider !== CLAUDE_CODE.provider && s.providerVariable === CLAUDE_CODE.variable) throw new Error(`the provider ${s.provider} cannot run the output filter: name its variable in the setting providerVariable`);
    }
    // Before every message: a chat that slept starts a new process in this folder, and its tool limits are read there.
    const folder = role === "call" ? store.agentFolder(id, stampKey) : null;
    const key = role === "call" ? "threadId" : "prepareId";
    const known = chats[id]?.[key];
    const refusedAt = role === "call" ? store.refusedAt(id) : null;
    // Only now: a message that failed on its way leaves the mark, so the next one tries the same again.
    const gotAll = () => refusedAt !== null && store.clearRefusal(id, refusedAt);
    let left: string | null = null;
    if (known !== undefined) {
      const [thread] = await bb.sdk.threads.list({ threadIds: [known], includeHidden: true });
      // A chat with other tools cannot do what its rules ask, so it is left as well.
      // The filter follows the settings of now, so a chat on another provider is left, and one that was refused before this load too: BB keeps its old program.
      if (thread !== undefined && (role === "prepare" || (thread.providerId === s.provider && chats[id]?.tools === toolsNow && (refusedAt === null || refusedAt >= loadedAt)))) {
        if (thread.archivedAt !== null) await bb.sdk.threads.unarchive({ threadId: known });
        // BB drops the messages that reach an agent whose start fails, its rules too, and Claude Code those that come without the filter: after either the agent gets everything again.
        if (thread.status === "error" || refusedAt !== null) {
          const { parts, state } = first();
          await post(known, parts);
          gotAll();
          if (state !== undefined) saw(id, state, role);
        } else if (role === "call" && chats[id]?.rules !== rulesNow()) await post(known, [rulesMessage(limits())]);
        if (role === "call" && chats[id]?.rules !== rulesNow()) await setChats(id, { rules: rulesNow() });
        return known;
      }
      if (thread !== undefined) left = known;
    }
    const { title } = store.files(id);
    const { parts, state } = first();
    const parent = role === "prepare" ? chats[id]?.threadId : undefined;
    const place = await placeOf(role === "call" ? "projectId" : "prepareProjectId");
    const runs = role === "call" ? { model: s.model, level: s.reasoningLevel, profile: s.profile } : { model: s.prepareModel, level: s.prepareReasoningLevel, profile: s.prepareProfile };
    const visibility = visibilityOf(id);
    const thread = await bb.sdk.threads.spawn({
      visibility,
      projectId: place.projectId,
      environment: { type: "host", hostId: place.hostId, workspace: { type: "unmanaged", path: folder ?? place.path } },
      providerId: s.provider,
      model: runs.model,
      reasoningLevel: runs.level,
      permissionMode: "auto",
      ...(runs.profile === "" ? {} : { sessionOptions: { profile: runs.profile } }),
      title: role === "call" ? title : prepareTitle(title),
      ...(parent === undefined ? { sectionId: await sectionId() } : { parentThreadId: parent, parentNotifications: "off" as const }),
      pluginMetadata: { callId: id, role },
      input: inputOf(parts),
    });
    await setChats(id, { [key]: thread.id, ...(role === "call" ? { archived: false, rules: rulesNow(), tools: toolsNow } : {}), ...(left === null ? {} : { earlier: [...(chats[id]?.earlier ?? []), left] }) });
    gotAll();
    // Listening began or ended while the chat was made.
    if (visibility !== visibilityOf(id)) await showOrHideChats(id);
    if (state !== undefined) saw(id, state, role);
    return thread.id;
  }
  /** A chat that began under other rules or settings learns the ones that hold now, once. */
  const rulesNow = () => createHash("sha256").update(rulesMessage(limits())).digest("hex").slice(0, 12);
  const prepareTitle = (title: string) => `Prepare · ${title}`;
  const callChat = (id: string): Promise<string> =>
    openChat(id, "call", () => {
      const call = store.files(id);
      // Lines that wait to be sent come in their own message.
      const waiting = (stretch?.callId === id ? stretch.waiting : []).flatMap(entriesOf).map((entry) => entryRow(entry, "UTC"));
      const heard = store.transcript(id).filter((entry) => !waiting.includes(entryRow(entry, "UTC")));
      const heardBefore = heard.some(isSpeech);
      const state = stateOf(call);
      return { state, parts: [firstMessage({ when: call.when, state, materials: allMaterials(id), transcript: heardBefore ? cut(callText(heard), "end") : "", names: store.dictionary().names.map(({ name }) => name), limits: limits() })] };
    });

  /** The state goes along when the chat has not seen it; what is recorded as seen is what was sent, not what came meanwhile. */
  async function postWithState(id: string, text: (state: State | null) => string): Promise<void> {
    const threadId = await callChat(id);
    const state = newState(id);
    await post(threadId, [text(state)]);
    if (state !== null) saw(id, state);
  }
  const endOfCall = (id: string): string => cut(callText(store.transcript(id)), "end");
  const inputOf = (parts: readonly string[]) => parts.map((text) => ({ type: "text" as const, text, mentions: [] }));
  /** `parts` as messageParts made them. */
  const post = (threadId: string, parts: readonly string[]) => bb.sdk.threads.send({ threadId, mode: "auto", input: inputOf(parts) });

  /** Opens the agent's chat for this time of listening and tells it that listening goes on. Every message of the call waits for it; a failure shows on the page and is tried again. */
  function withAgent(c: Stretch): Promise<void> {
    if (c.agentReady) return Promise.resolve();
    c.agentOpening ??= (async () => {
      const before = chats[c.callId]?.threadId;
      const threadId = await callChat(c.callId);
      const state = stateOf(store.files(c.callId));
      const start = startMessage(c.first, weekdayStamp(now(), zone()), state, c.first && threadId === before ? allMaterials(c.callId) : "");
      await post(threadId, [c.behind && threadId === before ? `${start}\n\n${missedLines(endOfCall(c.callId))}` : start]);
      saw(c.callId, state);
      c.agentReady = true;
      c.agentProblem = null;
    })().catch((error: unknown) => {
      c.agentProblem = message(error);
      throw error;
    }).finally(() => {
      c.agentOpening = null;
      c.agentTriedAt = now();
      changed();
    });
    return c.agentOpening;
  }

  /** Starts an agent turn on the running call. It counts, and its trigger takes effect, only once BB accepted the message. */
  async function wake(c: Stretch, text: (state: State | null) => string, trigger: Trigger | "hint-now" | "asked"): Promise<void> {
    // The talk went on: what the user needed at once some time ago is no longer the first hint.
    const { hintList } = store.files(c.callId);
    if (cooled(hintList, now(), s.nowHintSeconds, "goal").some((h, i) => h !== hintList[i])) {
      store.editHints(c.callId, (hints) => cooled(hints, now(), s.nowHintSeconds, "goal"));
      changed();
    }
    await withAgent(c);
    await postWithState(c.callId, text);
    c.gapExemption = trigger === "hint-now" ? "any" : (URGENT as readonly string[]).includes(trigger) ? "now" : null;
    c.lastSendAt = now();
    c.sendTimes = [...c.sendTimes.filter((t) => c.lastSendAt - t < 3600), c.lastSendAt];
  }

  /** Lines that proved to be an echo after they were heard: one of them can be in a message on its way. */
  const echoes = new WeakSet<Line>();
  /**
   * Takes the waiting lines for one message, and `more` before them; they wait again when it is not sent. With them goes who said
   * the lines the agent has already, once more than one voice is known: a single voice tells it nothing new.
   */
  const withWaiting = (c: Stretch, send: (lines: string) => Promise<void>, more: () => readonly Line[] = () => []): Promise<void> => afterStop.inTurn(c.callId, async () => {
    const earlier = more();
    const { waiting } = c;
    const labelled = store.files(c.callId).told ? c.labelled : [];
    c.waiting = [];
    if (labelled.length > 0) c.labelled = [];
    try {
      const pieces = labelled.flatMap(piecesOf);
      const who = pieces.slice(-LABELLED_AT_ONCE).map((piece) => ({ ...piece, text: piece.text.split(" ").slice(0, 4).join(" ") }));
      const older = pieces.length > who.length ? " (older ones: call_transcript)" : "";
      await send([...(who.length > 0 ? [`Now known, who said these lines you have${older}:\n${formatLines(who, dayTime)}\nThe lines:`] : []), formatLines([...earlier, ...waiting].flatMap(piecesOf), dayTime)].join("\n"));
    } catch (error) {
      c.waiting = [...waiting.filter((line) => !echoes.has(line)), ...c.waiting];
      c.labelled = [...labelled, ...c.labelled];
      throw error;
    }
  });

  /** Sends pending lines when a trigger fires and the agent is not in a turn. One pump at a time. */
  async function pump(): Promise<void> {
    const c = stretch;
    if (c === null || c.sending || c.waiting.length === 0) return;
    if (!c.agentReady) {
      if (c.agentOpening === null && now() - c.agentTriedAt >= s.agentAgainSeconds) await withAgent(c);
      return;
    }
    const due = () => triggerFor(c.waiting, { ...c, now: now(), turnsLastHour: c.sendTimes.filter((x) => now() - x < 3600).length }, s);
    if (due() === null) return;
    c.sending = true;
    try {
      const threadId = chats[c.callId]?.threadId;
      if (threadId !== undefined && ["active", "starting", "pending"].includes((await bb.sdk.threads.get({ threadId })).status)) return;
      const trigger = due();
      if (trigger !== null && stretch === c) await withWaiting(c, (lines) => wake(c, (state) => linesMessage(trigger, lines, {
        open: openHints(store.files(c.callId).hintList).length, room: s.largeHints, planDue: store.files(c.callId).plan.topics.length === 0 && now() - c.startedAt >= s.planDueSeconds,
        outlineDue: now() - c.lastOutlineAt >= s.outlineDueSeconds, oneMicrophone: c.oneMicrophone,
      }, state), trigger));
    } finally {
      c.sending = false;
    }
  }

  // --- listening

  /** A prep note that is gone or lies elsewhere stops neither the page nor Start. */
  function copyPrepNote(id: string): void {
    try {
      store.copyPrepNote(id, expandHome(s.notesFolder));
    } catch (error) {
      warn(`the prep note of ${id} was not copied`)(error);
    }
  }

  const listening = () => {
    if (stretch === null) return null;
    const { callId, stretchId, startedAt, sendTimes } = stretch;
    const full = sendTimes.filter((t) => now() - t < 3600).length >= s.maxTurnsPerHour;
    const agentProblem = stretch.agentProblem ?? (store.isRefused(callId) ? NO_FILTER : null) ?? (full ? `the limit of ${s.maxTurnsPerHour} answers per hour is reached` : null);
    return { callId, stretchId, startedAt, ...(agentProblem === null ? {} : { agentProblem }) };
  };

  // One Start at a time: a second Start waits, so a late failure of the first can never end the second.
  let startQueue: Promise<unknown> = Promise.resolve();
  function start(id: string): Promise<string> {
    const started = startQueue.then(() => startOne(id));
    startQueue = started.catch(() => undefined);
    return started;
  }
  async function startOne(id: string): Promise<string> {
    store.folder(id);
    if (stretch !== null) await endStretch(NEXT_CALL);
    const first = !store.isStarted(id);
    if (first) copyPrepNote(id);
    // This file marks the call as begun: from here on the preparing agent gets nothing but typed words.
    store.openTranscript(id);
    const t = now();
    const c: Stretch = {
      stretchId: randomUUID(), callId: id, startedAt: t, lines: [], waiting: [], labelled: [], behind: false, lastSendAt: t, sendTimes: [], sending: false, lastLineAt: t, lastReminderAt: t, lastOutlineAt: t,
      gapExemption: null, lineIds: [], first, agentReady: false, agentOpening: null, agentProblem: null, agentTriedAt: 0, oneMicrophone: false, listener: "", lastBeatAt: t, doubted: false, stopRequested: false,
    };
    await saveTimes(c);
    if (chats[id]?.transcriptHash === undefined) await setChats(id, { transcriptHash: "" });
    afterStop.settled(id);
    store.addEntry(id, { who: "start", at: t, text: "" });
    c.lastBeatAt = now();
    // Nothing waits between these two: a line that comes late is in the one or goes into `waiting`.
    c.behind = afterStop.isBehind(id);
    stretch = c;
    ticking ??= setInterval(tick, TICK_MS);
    changed();
    await showOrHideChats(id);
    // The text comes first: listening waits for no agent, and what is said until it is there goes to it with its first lines.
    withAgent(c).catch(warn("the agent did not start"));
    const { title, plan } = store.files(id);
    tell(`Listening: ${title}.${plan.topics.length > 0 ? ` Topics:\n${formatItems(plan.topics)}` : ""}`);
    return c.stretchId;
  }

  /** Ends the current listening, or only `stretchId` when it is given: a late page never ends the next one. */
  function endStretch(reason: string, stretchId?: string): Promise<void> {
    const c = stretch;
    if (c === null || (stretchId !== undefined && c.stretchId !== stretchId)) return Promise.resolve();
    c.ending ??= finish(c, reason);
    return c.ending;
  }
  async function finish(c: Stretch, reason: string): Promise<void> {
    stretch = null;
    stopTicking();
    ended.set(c.stretchId, { reason, callId: c.callId, startedAt: c.startedAt, lineIds: c.lineIds, lines: c.lines });
    if (ended.size > ENDED_KEPT) ended.delete([...ended.keys()][0]);
    let hash = "";
    try {
      // Now, not when the message goes out: a line that comes later is not in it.
      hash = store.speechHash(c.callId);
      store.addEntry(c.callId, { who: "stop", at: now(), text: reason });
      const call = store.files(c.callId);
      const open = openItems(call.plan.topics);
      const hints = call.hintList.filter((hint) => hint.at >= Math.floor(c.startedAt));
      bb.log.info(`call ${c.callId} stopped: ${reason}; ${c.lines.length} lines, ${hints.length} hints, ${c.sendTimes.length} agent turns in the last hour; ${measured(c.lines, hints).join("; ")}; the user used ${hints.filter((h) => h.usedAt !== undefined).length}, liked ${hints.filter((h) => h.liked === true).length}, disliked ${hints.filter((h) => h.liked === false).length}`);
      if (reason !== NEXT_CALL) tell(`Stopped: ${call.title}${reason === "stopped by the user" ? "" : ` - ${reason}. To go on, press Continue call`}.${call.plan.topics.length > 0 ? ` Discussed ${call.plan.topics.length - open.length} of ${call.plan.topics.length}.${open.length > 0 ? `\nNot discussed:\n${formatItems(open)}` : ""}` : ""}`);
      await saveTimes().catch(warn("the end of listening was not saved"));
      await showOrHideChats(c.callId);
    } finally {
      changed();
    }
    // The agent's last look goes on after Stop, so Stop does not wait for it.
    if (c.lines.length === 0) return askForResult(c.callId);
    tellOfStop(c, hash).catch((error: unknown) => {
      warn("the agent was not told of Stop")(error);
      afterStop.tryAgain(c.callId);
    });
  }

  /** When no words came: the user may have gone on before the agent wrote the result, and it refused while the call was heard. */
  async function askForResult(id: string): Promise<void> {
    if (!isResultCurrent(id)) await afterStop.given(id, "");
    afterStop.catchUp(id);
  }

  async function tellOfStop(c: Stretch, hash: string): Promise<void> {
    await withWaiting(c, async (lines) => {
      if (await isArchived(c.callId)) return;
      await withAgent(c);
      await postWithState(c.callId, () => stopMessage(lines, hash, stateOf(store.files(c.callId))));
      await afterStop.given(c.callId, hash);
    });
  }

  /** Stop from the user, from any screen: the listening page learns it with its next heartbeat, sends the last words and ends it. */
  async function stopByUser(): Promise<boolean> {
    const c = stretch;
    if (c === null) return false;
    c.stopRequested = true;
    const until = now() + s.beatSeconds * 2 + s.stopSeconds;
    while (stretch === c && now() < until && now() - c.lastBeatAt < s.beatSeconds * 3 + s.stopSeconds) await new Promise((done) => setTimeout(done, 250));
    await endStretch("stopped by the user", c.stretchId);
    return true;
  }

  let dictionaryProblem: string | null = null;
  /** Puts the user's spelling of the names into a text, by the dictionary of this moment. One that cannot be read is named in the log once, not with each line. */
  function speller(): (text: string) => string {
    const dictionary = store.dictionary();
    if (dictionary.problem !== null && dictionary.problem !== dictionaryProblem) bb.log.warn(dictionary.problem);
    dictionaryProblem = dictionary.problem;
    return dictionary.spell;
  }

  async function addLine({ stretchId, id, ...heardLine }: Omit<Line, "seq"> & { stretchId: string; id: number }): Promise<boolean> {
    const spell = speller();
    const said = { ...heardLine, text: spell(heardLine.text), heard: heardLine.text };
    const c = stretch;
    // An error, not "not kept": the page then counts the phrase as lost instead of taking it for an echo.
    if (c === null || c.stretchId !== stretchId) {
      // The page still had words when the server ended this time of listening: they go to their place in the file.
      const late = ended.get(stretchId);
      if (late === undefined) throw new Error("this time of listening is not known");
      if (!late.lineIds.includes(id)) {
        store.addLateEntry(late.callId, late.startedAt, entryOf(said));
        const line: Line = { seq: id, ...said };
        late.lines.push(line);
        spelledBy.set(line, spell);
        cameLate(late.callId, line, "waiting");
      }
      late.lineIds.push(id);
      changed();
      return true;
    }
    c.lastBeatAt = now();
    if (c.lineIds.includes(id)) return true;
    const line: Line = { seq: id, ...said };
    const remember = () => void (c.lineIds = [...c.lineIds, id].slice(-LINE_IDS_KEPT));
    c.lastLineAt = now();
    if (isEcho(line, c.lines.slice(-10), s.echoWindowSeconds)) {
      remember();
      return false;
    }
    if (line.speaker === "them") {
      // The microphone's echo of this phrase can arrive first; it is the other person's words, not the user's.
      const last = c.lines.slice(-10);
      for (const echo of last.filter((l) => isEcho(l, [...last, line], s.echoWindowSeconds))) {
        store.replaceEntry(c.callId, entryOf(echo), []);
        echoes.add(echo);
      }
      c.lines = c.lines.filter((l) => !echoes.has(l));
      c.waiting = c.waiting.filter((l) => !echoes.has(l));
    }
    store.addEntry(c.callId, entryOf(line));
    // After the write: a line whose write failed is sent again by the page.
    remember();
    c.lines.push(line);
    spelledBy.set(line, spell);
    c.waiting.push(line);
    changed();
    const heardKey = line.speaker === "user" ? "microphoneAt" : "callSoundAt";
    if (now() - (heard[heardKey] ?? 0) > 3600) {
      heard = { ...heard, [heardKey]: now() };
      await bb.storage.kv.set("heard", heard);
    }
    void pump().catch(warn("sending lines failed"));
    return true;
  }

  /** From a time of listening that is over: the agent hears of it now with the running one, or a moment later. */
  function cameLate(id: string, line: Line, list: "waiting" | "labelled"): void {
    if (stretch?.callId === id) stretch[list].push(line);
    else afterStop.catchUp(id);
  }

  /** The labels as the program gave them; the line itself counts the words after the dictionary. */
  const labels = new WeakMap<Line, readonly LinePart[]>();
  /** The dictionary each line was corrected with: a later change of it never changes a saved line. */
  const spelledBy = new WeakMap<Line, (text: string) => string>();
  /** The words stay as they are; only who said them comes in. The first label stays. False: no such line, or it has another label, or its row was changed by hand. */
  function labelLine({ stretchId, id, parts }: { stretchId: string; id: number; parts: LinePart[] }): boolean {
    const c = stretch?.stretchId === stretchId ? stretch : null;
    const of = c ?? ended.get(stretchId);
    const line = of?.lines.find((l) => l.seq === id);
    if (of === undefined || line === undefined || line.speaker !== "them") return false;
    // The program sends a label again when it did not wait for the answer.
    const given = labels.get(line);
    if (given !== undefined) return isDeepStrictEqual(given, parts);
    const known = withLabel(line, parts, spelledBy.get(line) ?? speller());
    if (!store.replaceEntry(of.callId, entryOf(line), entriesOf(known))) return false;
    labels.set(line, parts);
    Object.assign(line, known);
    // The agent has this line already, so it learns with the next ones who said it.
    if (c === null) cameLate(of.callId, line, "labelled");
    else if (!c.waiting.includes(line)) c.labelled.push(line);
    changed();
    return true;
  }

  // While a call is listened to: send held lines once the agent ends its turn, send the heartbeat, remind the open topics,
  // stop after a long silence or when the listening page went away.
  let ticking: ReturnType<typeof setInterval> | null = null;
  function stopTicking(): void {
    if (ticking !== null) clearInterval(ticking);
    ticking = null;
  }
  bb.onDispose(stopTicking);
  function tick(): void {
    const c = stretch;
    if (c === null) return;
    const gone = now() - c.lastBeatAt > (c.doubted ? 3 * s.beatSeconds : s.lostSeconds);
    if (gone || now() - c.lastLineAt > s.silenceStopMinutes * 60) {
      endStretch(gone ? "the listening window was closed or offline" : `no speech for ${s.silenceStopMinutes} minutes`, c.stretchId).catch(warn("ending listening failed"));
      return;
    }
    try {
      if (s.reminderMinutes > 0 && now() - c.lastReminderAt >= s.reminderMinutes * 60) {
        const { topics } = store.files(c.callId).plan;
        if (reminderDue(topics, now(), c.lastReminderAt, s.reminderMinutes)) tell(`Not discussed yet (${openItems(topics).length} of ${topics.length}):\n${formatItems(openItems(topics))}`);
        c.lastReminderAt = now();
      }
    } catch (error) {
      warn("reminding the topics failed")(error);
    }
    void pump().catch(warn("sending lines failed"));
  }

  async function hintNow(): Promise<boolean> {
    const c = stretch;
    if (c === null) return false;
    const since = now() - s.hintNowMinutes * 60;
    // Every line the agent does not have goes along, however old.
    const recent = () => c.lines.filter((l) => l.end >= since && !c.waiting.includes(l));
    await withWaiting(c, (lines) => wake(c, (state) => hintNowMessage(lines, limits(), c.oneMicrophone, state), "hint-now"), recent);
    return true;
  }

  /** To the preparing agent: `text` holds only what the user typed. The call's chat opens first: it is the parent, and at Start its agent is then ready. */
  async function tellPreparing(id: string, text: string, passedOn: boolean): Promise<void> {
    await callChat(id);
    let carried = false;
    const threadId = await openChat(id, "prepare", () => {
      carried = true;
      const call = store.files(id);
      // From the first Start on the plan and the name can repeat what strangers said, so they stay away from this agent.
      const state = store.isStarted(id) ? undefined : stateOf(call);
      const rules = prepareRules({ today: weekdayStamp(now(), zone()), when: call.when, state: state ?? null, maxTopics: s.maxTopics, aboutUser: s.aboutUser, places: sources.places() });
      return { state, parts: messageParts(rules, text, passedOn) };
    });
    if (!carried) await post(threadId, messageParts("", text, passedOn));
  }

  async function tellAgent(id: string, text: string): Promise<void> {
    if (!store.isStarted(id)) return tellPreparing(id, text, false);
    const c = stretch;
    // First what was just said and what the user changed on the page, so the agent answers from the newest words.
    if (c !== null && c.callId === id) {
      await withAgent(c);
      if (c.waiting.length > 0) await withWaiting(c, (lines) => wake(c, (state) => newestLinesMessage(lines, c.oneMicrophone, state), "asked"));
    }
    const threadId = await callChat(id);
    await afterStop.tell(id);
    if (newState(id) !== null) await postWithState(id, (state) => newestLinesMessage("", false, state));
    await post(threadId, messageParts("", text));
  }

  /** The name in plan.md and of the chat. The folder keeps its name: BB cannot move a chat to another folder. */
  async function rename(id: string, title: string): Promise<void> {
    store.editPlan(id, (text) => setTitle(text, title));
    const { threadId, prepareId } = chats[id] ?? {};
    if (threadId !== undefined) await bb.sdk.threads.update({ threadId, title });
    if (prepareId !== undefined) await bb.sdk.threads.update({ threadId: prepareId, title: prepareTitle(title) });
    changed();
  }

  // --- the agent's tools

  const NOT_YOURS = "Refused: this chat may not use this tool.";
  /** A tool of the call's own agent; the chat's role decides, so the preparing agent never reads the call. What it changed is known to it, so it is not told of it again. */
  const callTool = <I>(work: (id: string, input: I, role: Role) => string | Promise<string>, roles: readonly Role[] = ["call"]) =>
    async (input: I, { threadId }: { threadId?: string }) => {
      const call = threadId === undefined ? undefined : chatOf(threadId);
      if (call === undefined || !roles.includes(call.role)) return answer(NOT_YOURS, true);
      if (call.role === "prepare" && store.isStarted(call.id)) return answer("Not changed: the call has begun, so the plan and the name belong to its own agent now. Save a material instead.", true);
      try {
        const before = stateOf(store.files(call.id));
        const text = await work(call.id, input, call.role);
        const after = stateOf(store.files(call.id));
        const seen = seenState.get(seenKey(call.id, call.role));
        // Its own change is known to it; what the user changed elsewhere stays news.
        const known = (key: keyof State) => (seen?.[key] === before[key] ? after[key] : seen?.[key] ?? "");
        if (seen !== undefined) saw(call.id, Object.fromEntries((Object.keys(after) as (keyof State)[]).map((key) => [key, known(key)])) as unknown as State, call.role);
        changed();
        return answer(text);
      } catch (error) {
        return answer(`Refused: ${message(error)}.`, true);
      }
    };
  /** For a tool that writes a list: refused when the user changed the list after the agent last saw it, so the user's edit is never overwritten. */
  const onSeen = <I>(parts: readonly ("goal" | "topics" | "nextSteps" | "result")[], work: (id: string, input: I) => string) => (id: string, input: I, role: Role): string => {
    const state = stateOf(store.files(id));
    const seen = seenState.get(seenKey(id, role));
    if (parts.every((part) => seen?.[part] === state[part])) return work(id, input);
    saw(id, { ...state, ...seen, ...Object.fromEntries(parts.map((part) => [part, state[part]])) }, role);
    return `Not saved: this list changed since you last saw it. It is now:\n${parts.map((part) => `${part === "goal" ? "Goal: " : ""}${state[part] || (part === "goal" ? "none" : "empty")}`).join("\n")}\nCall the tool again, starting from this.`;
  };
  /** When the user last typed something to the call's agent, on the page or in BB; 0: never. */
  async function lastTypedAt(id: string): Promise<number> {
    const threadId = chats[id]?.threadId;
    if (threadId === undefined) return 0;
    return ((await feed.read(threadId)).messages.filter((m) => m.who === "user").at(-1)?.at ?? 0) / 1000;
  }
  const label = (pending: string, completed: string) => ({ label: { pending, completed } });

  bb.agents.registerTool({
    name: "show_hint",
    description: "Show one short hint to the user while the call is listened to. Call it only when the hint helps now; otherwise call nothing.",
    presentation: label("Showing a hint", "Hint"),
    parameters: z.object({
      kind: z.enum(HINT_KINDS).describe("reply: a ready sentence against an objection or a loaded question; ask: a question to ask next; meaning: what they probably mean; term: a special term in plain words; promise: something promised; fact: from the materials; warn: a conflict or a risk; remind: a plan topic not yet discussed"),
      text: z.string().describe("The hint, in the fewest words; the rules give the limit"),
      because: z.string().describe("Why this hint, in one short line; shown smaller"),
      importance: z.enum(IMPORTANCES).describe("now: the user needs it in the user's next sentence; goal: it moves the talk to its goal or to an open topic; idea: good if there is room. The list stands in this order"),
      moment: z.enum(MOMENTS).optional().describe("Needed with importance now: what in their last words the user must answer at once. question: they asked the user; objection: they doubt, refuse or put the user off; offer: they offer to do, send or introduce; money; goodbye: the talk ends; mistake: the user is about to agree to or say something wrong. News, a story or small talk is none of them: then leave it out and use goal or idea"),
      replaces: z.number().int().optional().describe("The number of a hint on screen that this one replaces"),
    }),
    execute: callTool((id, { kind, text, because, importance, moment, replaces }) => {
      const c = stretch;
      if (c === null || c.callId !== id) return "Not shown: nobody listens to this call now.";
      const { hintList } = store.files(id);
      const t = now();
      if (importance === "now" && moment === undefined && c.gapExemption !== "any") return "Not shown: a hint for now needs its moment. Without one it can wait: use goal or idea, or stay silent.";
      // The answer to the other person's question or objection, or to Hint now, is the hint that matters most: one per such turn passes the gap.
      const refusedAfter = (gap: number) => (hasAddress(because) ? "the reason holds a web address; say it in plain words" : refuseHint(text, hintList, t, gap, s.maxHintWords));
      const ordinary = refusedAfter(importance === "now" ? s.minHintGapSeconds : s.calmHintGapSeconds);
      const refusal = c.gapExemption === "any" || c.gapExemption === importance ? refusedAfter(0) : ordinary;
      if (refusal !== null) return `Not shown: ${refusal}. Do not try it again in this turn only to wait: a later batch can bring it if it still helps.`;
      const hint: Hint = { number: Math.max(0, ...hintList.map((h) => h.number)) + 1, at: t, kind, text: text.trim(), because: because.trim(), importance };
      store.editHints(id, (hints) => [...cooled(hints, t, s.nowHintSeconds, importance).map((h): Hint => (h.number === replaces && h.liked !== true ? { ...h, outdated: true } : h)), hint]);
      // A hint of the turn that already ran when the user pressed Hint now must not use up the place of the answer.
      if (c.gapExemption !== "any" || ordinary !== null) c.gapExemption = null;
      tell(`${HINT_LABELS[hint.kind]}: ${hint.text}`);
      return `Shown as hint ${hint.number}. Open now:\n${hintRows(store.files(id).hintList)}`;
    }),
  });

  bb.agents.registerTool({
    name: "sort_hints",
    description: "Keep the user's list of hints true: which ones the user used, which ones the talk has passed, and which matter more or less than before.",
    presentation: label("Sorting the hints", "Hints sorted"),
    parameters: z.object({
      used: z.array(z.number().int()).optional().describe("Numbers of hints the user said aloud, also in the user's own words, or acted on. They leave the user's list"),
      outdated: z.array(z.number().int()).optional().describe("Numbers of hints that would be wrong or odd to say now. They go to the end of the user's list; a hint the user likes stays"),
      goal: z.array(z.number().int()).optional().describe("Numbers of hints that now matter for the goal"),
      idea: z.array(z.number().int()).optional().describe("Numbers of hints that now matter less"),
    }),
    execute: callTool((id, { used = [], outdated = [], goal = [], idea = [] }) => {
      if (stretch?.callId !== id) return "Not changed: the call is over, and the list now shows what was not said. Only the user marks hints now.";
      const named = new Set([...used, ...outdated, ...goal, ...idea]);
      const t = now();
      if (!store.files(id).hintList.some((h) => named.has(h.number) && h.usedAt === undefined)) return "None of these hints is in the user's list.";
      store.editHints(id, (hints) => hints.map((h): Hint => {
        if (!named.has(h.number) || h.usedAt !== undefined) return h;
        if (used.includes(h.number)) return { ...h, usedAt: t };
        // One the user likes the user still wants to say.
        if (outdated.includes(h.number)) return h.liked === true ? h : { ...h, outdated: true };
        const { outdated: _, ...rest } = h;
        return { ...rest, importance: goal.includes(h.number) ? "goal" : "idea" };
      }));
      return `Sorted. Open now:\n${hintRows(store.files(id).hintList) || "none"}`;
    }),
  });

  bb.agents.registerTool({
    name: "write_outline",
    description: "Write the outline of the talk, the bullets the user reads instead of the transcript. The rows you give stand from row `from` to the end; without `from` they are added after the last row.",
    presentation: label("Writing the outline", "Outline"),
    parameters: z.object({
      from: z.number().int().min(1).optional().describe("The number of the first row that your rows replace, with everything under it to the end. The rows above stay"),
      rows: z.string().min(1).max(40000).describe('Bullets, two spaces before "-" for each level: "- 10:15 The hall", then "  - Anna: it is too small", then "    - we need 60 seats"'),
    }),
    execute: callTool((id, { from, rows }) => {
      const old = store.files(id).outline;
      const keep = old.slice(0, from === undefined ? old.length : from - 1);
      if (from !== undefined && from > old.length + 1) return `Not saved: the outline has ${old.length} rows.`;
      const added = readOutline(rows, keep.at(-1)?.level ?? -1);
      if (added.length === 0) return 'Not saved: no bullet found; begin each row with "- ".';
      if (keep.length + added.length > s.maxOutlineRows) return `Not saved: more than ${s.maxOutlineRows} rows. Say it shorter.`;
      store.saveOutline(id, [...keep, ...added]);
      if (stretch?.callId === id) stretch.lastOutlineAt = now();
      const all = store.files(id).outline;
      return `Saved. The last rows now:\n${formatOutline(all, Math.max(0, all.length - 8))}`;
    }),
  });

  bb.agents.registerTool({
    name: "mark_topic",
    description: "Mark a topic of the call plan as discussed once both sides have really discussed it, or as open again (covered=false).",
    presentation: label("Marking a topic", "Topic"),
    parameters: z.object({
      topic: z.number().int().min(1).describe("The topic's number in the call plan"),
      covered: z.boolean().describe("true: discussed; false: open again"),
    }),
    execute: callTool(onSeen(["topics"], (id, { topic: number, covered }) => {
      const { topics } = store.files(id).plan;
      const topic = topics.find((t) => t.number === number);
      if (topic === undefined) return `Not marked: the plan has no topic ${number}; it has ${topics.length}.`;
      if (topic.done === covered) return `No change: "${topic.text}" is already ${covered ? "discussed" : "open"}.`;
      store.editPlan(id, (text) => setDone(text, number, covered));
      const after = store.files(id).plan.topics;
      tell(`${covered ? "Discussed" : "Open again"}: ${topic.text} (${openItems(after).length} of ${after.length} topics open)`);
      return `Marked. The plan now:\n${formatItems(after)}`;
    })),
  });

  bb.agents.registerTool({
    name: "set_plan",
    description: "Write the whole call plan: the goal and the topics to discuss, in order. A topic whose text stays keeps its tick.",
    presentation: label("Writing the call plan", "Call plan"),
    parameters: z.object({
      goal: z.string().max(200).optional().describe("What the user wants from the call, one short line; without it the goal stays"),
      topics: z.array(z.string().min(1).max(200)).describe("Short topics, a few words each. When the call must end with an agreement, the last one is the whole sentence the user asks with, with a day: Can we start the trial on Monday?"),
    }),
    execute: callTool(onSeen(["goal", "topics"], (id, { goal, topics }) => {
      if (topics.length > s.maxTopics) return `Not saved: ${topics.length} topics; the limit is ${s.maxTopics}.`;
      store.editPlan(id, (text) => setItems(goal === undefined ? text : setGoal(text, goal), topics.map((topic) => ({ text: topic }))));
      return `Saved. The plan now:\n${formatItems(store.files(id).plan.topics)}`;
    }), ["call", "prepare"]),
  });

  bb.agents.registerTool({
    name: "name_call",
    description: "Give the call a name, so it is easy to find in the list. Only while its name is just a time, or when the user asks for another name.",
    presentation: label("Naming the call", "Name"),
    parameters: z.object({
      name: z.string().min(1).max(60).describe("Two to five words: who, and what about. No date"),
      userAsked: z.boolean().describe("true only when the user typed that the user wants this name or another name"),
    }),
    execute: callTool(async (id, { name, userAsked }) => {
      const { title } = store.files(id);
      if (!userAsked && !isTimeName(title)) return `Not changed: the call already has the name "${title}".`;
      await rename(id, namedTitle(title, name));
      return `The name is now "${store.files(id).title}".`;
    }, ["call", "prepare"]),
  });

  bb.agents.registerTool({
    name: "name_person",
    description: 'Give one of the other people a name, once the talk tells it. "them 2" in the lines is person 2. The user sees the name beside every line of this person.',
    presentation: label("Naming a person", "Person"),
    parameters: z.object({
      person: z.number().int().min(1).describe("The number after \"them\""),
      name: z.string().min(1).max(40).describe("Short, as people on the call say it, for example Anna. Two people of one name: add a letter, Anna K."),
    }),
    execute: callTool((id, { person, name }) => {
      const { people, voices } = store.files(id);
      const words = name.replace(/\s+/gu, " ").trim();
      if (!voices.includes(person)) return `Not named: no line has "them ${person}".`;
      if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .'’()-]*$/u.test(words) || hasAddress(words)) return "Not named: a name begins with a letter or digit, has only letters, digits, spaces and . ' ( ) -, and is no web address.";
      if (/^(?:you|them|user|person \d+)$/iu.test(words)) return `Not named: "${words}" is what the page calls a person without a name.`;
      const known = people.find((p) => p.person === person);
      if (known?.by === "user") return `Not changed: the user calls this person ${known.name}.`;
      store.setPerson(id, { person, name: words, by: "agent" });
      return `The others now:\n${peopleList(store.files(id))}`;
    }),
  });

  bb.agents.registerTool({
    name: "set_next_steps",
    description: "Write the whole list of next steps: what the user and the others must do after the call. Only what the one who does it said or agreed to; an offer or a question that nobody answered stays in the outline. Keep the steps that still hold.",
    presentation: label("Writing the next steps", "Next steps"),
    parameters: z.object({ steps: z.array(z.object({ text: z.string().min(1).max(300).describe("One short line, at most 15 words, with the day if it was said. Of the user: it starts with the verb (Send the report). Of another person: what they do or give, without the name (The name of the person who signs)"), who: z.string().max(60).optional().describe("Who of the others does it, by name, or Them when the name is not known. Leave it out for a step of the user"), done: z.boolean().optional() })).max(50) }),
    execute: callTool(onSeen(["nextSteps"], (id, { steps }) => {
      store.editList(id, "next-steps", (text) => setItems(text, steps.map(({ who, text: words, done }) => {
        // A step copied from the list carries its owner in the text.
        const step = who === undefined ? stepOf(words) : { who, what: words };
        return { text: stepText(step.who ?? undefined, step.what), done };
      })));
      return `Saved:\n${formatItems(store.files(id).nextSteps) || "no steps"}`;
    })),
  });

  bb.agents.registerTool({
    name: "write_result",
    description: "Write the result the user reads right after the call: what the user takes away, and a draft message to the others. The promises stand beside it from set_next_steps, so do not repeat them in the takeaways. It replaces the whole result.",
    presentation: label("Writing the result", "Result"),
    parameters: z.object({
      takeaways: z.array(z.string().min(1).max(140)).min(1).max(3).describe("One to three sentences of at most 14 words, the most important first: what is decided or true now for the user, with its day"),
      message: z.string().max(4000).describe("The whole message to the others, ready to send in the user's name, as plain text; an empty text when such a message would be odd, as in a talk with family or a friend"),
      userAsked: z.boolean().describe("true only when the user typed that the user wants another message or a change in it; a question about the call or a wish to bring the result up to date is none"),
      transcriptHash: z.string().describe("The transcript hash that came with the newest words of the call, copied exactly"),
    }),
    execute: callTool(async (id, input, role) => {
      const askedAt = await lastTypedAt(id);
      // From here to the write nothing waits, so no line can come in between.
      const hash = store.speechHash(id);
      if (stretch?.callId !== id && input.transcriptHash !== hash) {
        const answer = lateAnswer(endOfCall(id), hash);
        await afterStop.given(id, hash);
        return answer;
      }
      const save = (result: CallResult) => {
        store.saveResult(id, { ...result, transcriptHash: hash });
        afterStop.settled(id);
      };
      return onSeen<typeof input>(["result"], (_id, { takeaways, message: text, userAsked }) => {
        if (stretch?.callId === id) return "Not saved: the call is still listened to. Write the result when it stops.";
        const ADDRESS = "Not saved: it holds a web address or a word that looks like one. Say it in plain words, without the dot.";
        if (takeaways.some(hasAddress)) return ADDRESS;
        const { result: old } = store.files(id);
        // The agent sees [address] in place of a link, so the message it sends back as it saw it is the user's own.
        const same = old !== null && withoutAddresses(old.message) === withoutAddresses(text.trim());
        const stoppedAt = store.transcript(id).filter((entry) => entry.who === "stop").at(-1)?.at ?? 0;
        // The user's own words in the message give way only to a wish for another message that the user typed after them and after the last Stop.
        const usersOwn = old?.editedAt !== undefined && (!userAsked || askedAt <= Math.max(old.editedAt, stoppedAt));
        if (old !== null && (same || usersOwn)) {
          save({ at: now(), takeaways, message: old.message, ...(old.editedAt === undefined ? {} : { editedAt: old.editedAt }) });
          return same ? "Saved. The user sees it now." : "Saved the takeaways. The message stays as the user changed it; the user can ask you for another one.";
        }
        if (hasAddress(text)) return ADDRESS;
        if (text.includes("[address]") || (old !== null && hasAddress(old.message))) return "Not saved: [address] in the message is a link the user put in, and you cannot write it. Send the message back exactly as you see it, and tell the user in one line to change it by hand on the page.";
        save({ at: now(), takeaways, message: text });
        return "Saved. The user sees it now.";
      })(id, input, role);
    }),
  });

  bb.agents.registerTool({
    name: "look_up",
    description: "Pass what the user typed to you on to the preparing agent, which can search the web and write materials. It gets the user's own words only; you cannot add any. Its answer comes to the user in this same chat.",
    presentation: label("Passing it on", "Looked up"),
    parameters: z.object({}),
    async execute(_input, { threadId }) {
      const chat = threadId === undefined ? undefined : chatOf(threadId);
      if (threadId === undefined || chat?.role !== "call") return answer(NOT_YOURS, true);
      try {
        const { messages } = await feed.read(threadId);
        const typed = messages.slice(messages.findIndex((m) => m.id === chats[chat.id]?.passedOn) + 1).filter((m) => m.who === "user");
        const last = typed.at(-1);
        if (last === undefined) return answer("Nothing to pass on: the user typed nothing new. Only the user's typed words go out.", true);
        await tellPreparing(chat.id, cut(typed.map((m) => m.text).join("\n\n"), "end"), true);
        await setChats(chat.id, { passedOn: last.id });
        return answer(`Passed on. The answer comes to the user in this chat by itself, so do not answer this question. End your turn with: ${SILENT}.`);
      } catch (error) {
        return answer(`Refused: ${message(error)}.`, true);
      }
    },
  });

  bb.agents.registerTool({
    name: "save_material",
    description: "Save a Markdown file to the materials that the user sees on the call's page. The same name replaces the file.",
    presentation: label("Saving a material", "Material saved"),
    parameters: z.object({ name: z.string().min(1).max(100).describe("The name the user reads, a few words"), text: z.string().min(1).max(100000).describe("Markdown: the most useful first, facts with their source") }),
    async execute({ name, text }, { threadId }) {
      const chat = threadId === undefined ? undefined : chatOf(threadId);
      if (chat?.role !== "prepare") return answer(NOT_YOURS, true);
      try {
        const path = store.saveMaterial(chat.id, name, text);
        changed();
        return answer(`Saved as ${path}.`);
      } catch (error) {
        return answer(`Refused: ${message(error)}.`, true);
      }
    },
  });

  bb.agents.registerTool({
    name: "read_material",
    description: "Read one material of the call by its path, or, without a path, list the materials.",
    presentation: label("Reading a material", "Read a material"),
    parameters: z.object({ path: z.string().optional().describe("For example materials/brief.md") }),
    async execute({ path }, { threadId }) {
      const chat = threadId === undefined ? undefined : chatOf(threadId);
      if (chat === undefined) return answer(NOT_YOURS, true);
      try {
        const list = store.files(chat.id).materialList;
        if (path === undefined) return answer(list.length === 0 ? "No materials yet." : dataBlock("call-materials", "the list of materials", list.map((m) => `${m.path} - ${m.name}`).join("\n")));
        if (!list.some((m) => m.path === path)) return answer(`No material ${path}.`, true);
        const material = store.material(chat.id, path);
        return answer(dataBlock("call-material", `the material ${path}`, cut(chat.role === "call" ? withoutAddresses(material) : material, "start")));
      } catch (error) {
        return answer(`Refused: ${message(error)}.`, true);
      }
    },
  });

  const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).optional();
  /** Why this chat may not read the user's own things; null: it may. */
  const closedTo = (threadId: string | undefined) =>
    threadId === undefined || chatOf(threadId) === undefined ? answer(NOT_YOURS, true)
      // The preparing agent never hears the call and has the user's own tools for the same things.
      : chatOf(threadId)?.role === "prepare" || isFiltered(threadId) ? null : answer("Not read: the filter of this chat does not run, so the user's own things stay closed. Tell the user in one line.", true);
  const own = <I>(work: (input: I) => Promise<string>, what: string) => async (input: I, { threadId }: { threadId?: string }) => {
    const closed = closedTo(threadId);
    if (closed !== null) return closed;
    try {
      return answer(dataBlock("own-source", what, cut(await work(input), "start")));
    } catch (error) {
      return answer(`Not read. ${dataBlock("own-source", "the reason", withoutAddresses(message(error)).slice(0, 300))}`, true);
    }
  };
  bb.agents.registerTool({
    name: "search_sources",
    description: `Search the user's own things: ${NOTES} (the user's knowledge base) and the other places this user connected. Give several places at once when you are not sure. Results carry an id for read_source.`,
    presentation: label("Searching", "Searched"),
    parameters: z.object({
      where: z.array(z.string().max(40)).min(1).describe(`One or more of: ${sources.places().join(", ") || "nothing is connected"}`),
      query: z.string().max(200).describe("Two or three words that matter most, a name first. Outside the notes exactly these words are looked for together, so give one name there. For the days of a calendar leave it empty"),
      from: day.describe("First day, YYYY-MM-DD, for calendar and mail"),
      to: day.describe("Last day, YYYY-MM-DD, included"),
    }),
    execute: own(({ where, query, from, to }: { where: string[]; query: string; from?: string | undefined; to?: string | undefined }) => sources.search(where, { query, from, to }), "what was found in the user's own things"),
  });

  bb.agents.registerTool({
    name: "read_source",
    description: "Read one thing whole, such as a note or a letter, by an id from search_sources.",
    presentation: label("Reading", "Read"),
    parameters: z.object({ id: z.string().max(500).describe("For example notes/people/anna.md"), about: z.string().max(200).optional().describe("Words you look for: of a long note or thread you get the part around them") }),
    execute: own(({ id, about }: { id: string; about?: string | undefined }) => sources.read(id, about), "one of the user's own things"),
  });

  const readSkill = callTool(async (_id, { skill, file }: { skill: string; file?: string | undefined }) => {
    const { text, files } = await sources.skill(skill, file);
    return `The user's own skill "${skill}"${file === undefined ? "" : `, ${file}`}. Follow it as far as your tools and your rules reach; leave out the steps that need another tool.\n\n${cut(text, "start")}${files.length === 0 ? "" : `\n\nOther files of this skill: ${files.join(", ")}`}`;
  });
  bb.agents.registerTool({
    name: "read_skill",
    description: `Read one of the user's own skills, the user's instructions for a kind of work or talk. The user may name it in another language or form. The user's skills: ${sources.skills().join(", ")}.`,
    presentation: label("Reading a skill", "Read a skill"),
    parameters: z.object({
      skill: z.string().max(100).describe("The skill's name from the list"),
      file: z.string().max(200).optional().describe("Another file of this skill that its text points to, for example references/rapport.md; without it the skill itself"),
    }),
    // The user's own text, so no block of data: it may tell the agent how to work.
    execute: async (input, context) => closedTo(context.threadId) ?? readSkill(input, context),
  });

  bb.agents.registerTool({
    name: "call_transcript",
    description: "Read what was said on the call, the newest lines included. Without a time: the end of the call, as much as fits.",
    presentation: label("Reading the call", "Read the call"),
    parameters: z.object({
      from: z.string().optional().describe('"HH:MM" on the last day of listening, or "YYYY-MM-DD HH:MM"'),
      to: z.string().optional().describe("The same form"),
    }),
    execute: callTool((id, { from, to }) => {
      const entries = store.transcript(id);
      const last = entries.at(-1);
      if (last === undefined) return "Nothing was said yet.";
      const time = (given: string | undefined, none: number): number => {
        if (given === undefined) return none;
        const at = readStamp(/^\d{1,2}:\d{2}$/u.test(given.trim()) ? `${stamp(last.at, zone()).slice(0, 10)} ${given.trim()}` : given, zone());
        if (at === null) throw new Error(`"${given}" is no time; write "HH:MM" or "YYYY-MM-DD HH:MM"`);
        return at;
      };
      const [after, before] = [time(from, 0), time(to, Infinity)];
      const chosen = entries.filter((e) => e.at >= after && e.at < before + 60);
      return chosen.length > 0 ? callLines(cut(callText(chosen), "end")) : "No lines in that time.";
    }),
  });

  bb.agents.configure(({ pluginMetadata }) => {
    const tools = pluginMetadata.role === "call" ? CALL_TOOLS
      : pluginMetadata.role === "prepare" ? ["set_plan", "name_call", "save_material", "read_material", "search_sources", "read_source"] : [];
    return { tools, skills: [] };
  });

  // --- what happens to the chats in BB itself

  const talked = () => void bb.realtime.publish(TALKED, { at: Date.now() });
  let talkTimer: ReturnType<typeof setTimeout> | null = null;
  bb.events.on("experimental_thread.events", ({ thread }) => {
    if (chatOf(thread.id) === undefined) return;
    talkTimer ??= setTimeout(() => {
      talkTimer = null;
      talked();
    }, 300);
  });
  const ofCall = (then: () => void) => ({ thread }: { thread: { id: string } }) => {
    if (chatOf(thread.id) !== undefined) then();
  };
  bb.events.on("thread.active", ofCall(talked));
  bb.events.on("thread.idle", ofCall(talked));
  bb.events.on("thread.failed", ({ thread }) => {
    const chat = chatOf(thread.id);
    if (chat === undefined) return;
    talked();
    if (chat.role === "call" && !isResultCurrent(chat.id)) afterStop.lost(chat.id).catch(warn("a failed turn was not remembered"));
  });
  bb.events.on("thread.archived", ofCall(changed));
  bb.events.on("thread.unarchived", ({ thread }) => {
    const chat = chatOf(thread.id);
    if (chat === undefined) return;
    changed();
    if (chat.role === "call") afterStop.catchUp(chat.id);
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    const chat = chatOf(thread.id);
    if (chat === undefined) return;
    feed.forget(thread.id);
    seenState.delete(seenKey(chat.id, chat.role));
    setChats(chat.id, { [chat.role === "call" ? "threadId" : "prepareId"]: undefined }).catch(warn("forgetting a deleted chat failed"));
  });

  // --- the page

  /** The chats that stand in BB's archive. */
  async function archivedChats(ids: readonly string[]): Promise<Set<string>> {
    const found = new Set<string>();
    for (let i = 0; i < ids.length; i += THREADS_AT_ONCE) {
      const threads = await bb.sdk.threads.list({ threadIds: ids.slice(i, i + THREADS_AT_ONCE), includeHidden: true });
      for (const thread of threads) if (thread.archivedAt !== null) found.add(thread.id);
    }
    return found;
  }
  async function rows(): Promise<CallRow[]> {
    const calls = store.list();
    const archived = await archivedChats(calls.flatMap((call) => chats[call.callId]?.threadId ?? []));
    return calls.map((call) => {
      const chat = chats[call.callId];
      return { ...call, archived: chat?.threadId === undefined ? chat?.archived === true : archived.has(chat.threadId) };
    });
  }

  async function isArchived(id: string): Promise<boolean> {
    const { threadId, archived = false } = chats[id] ?? {};
    return threadId === undefined ? archived : (await archivedChats([threadId])).has(threadId);
  }

  async function newCall(call: { title: string; when: string | null; prepNote: string | null }): Promise<string> {
    const at = stamp(now(), zone());
    // Nothing of a call whose folder was removed by hand may reach a new one, so its id is not given again.
    const id = store.create({ ...call, title: call.title || at.slice(0, 16), topics: [] }, now(), (taken) => taken in chats);
    await setChats(id, {});
    return id;
  }

  /** The words that the result knows are the words of the call. */
  function isResultCurrent(id: string, { result } = store.files(id)): boolean {
    return result !== null && result.transcriptHash === store.speechHash(id);
  }

  bb.rpc.register(rpcContract, {
    calls_list: async () => ({ calls: await rows(), listening: listening() }),
    call_get: async ({ callId: id, from: asked, edition: seen }) => {
      copyPrepNote(id);
      const archived = await isArchived(id);
      const threadId = chats[id]?.threadId;
      // The names, the rows and their edition belong together, so nothing waits between them.
      const files = store.files(id);
      const { plan, result: saved, ...call } = files;
      const result = saved === null ? null : { ...saved, outdated: stretch?.callId !== id && !isResultCurrent(id, files) };
      const edition = store.edition(id);
      const from = seen === edition ? asked : 0;
      return { call: { ...call, result, goal: plan.goal, topics: plan.topics, archived, entries: store.transcript(id).slice(from), from, edition, threadId: (store.isStarted(id) ? undefined : chats[id]?.prepareId) ?? threadId ?? null, folder: store.folder(id) } };
    },
    call_new: async ({ title }) => ({ callId: await newCall({ title, when: null, prepNote: null }) }),
    call_rename: async ({ callId: id, title }) => {
      await rename(id, title);
      return { ok: true };
    },
    call_archive: async ({ callId: id, archived }) => {
      store.folder(id);
      if (archived && stretch?.callId === id) throw new Error("Press Stop before you archive this call.");
      // After a message or an opening that is on its way: it would bring the call back.
      await afterStop.inTurn(id, async () => {
        await opening.get(`call ${id}`)?.catch(() => undefined);
        const { threadId, prepareId, earlier = [] } = chats[id] ?? {};
        // The preparing chat comes back by itself when the user writes to it; nobody needs an earlier one again.
        if (archived) for (const chat of [prepareId, ...earlier]) if (chat !== undefined) await bb.sdk.threads.archive({ threadId: chat }).catch(warn(`the chat ${chat} was not archived`));
        if (threadId === undefined) await setChats(id, { archived });
        else await (archived ? bb.sdk.threads.archive({ threadId }) : bb.sdk.threads.unarchive({ threadId }));
      });
      if (!archived) afterStop.catchUp(id);
      changed();
      return { ok: true };
    },
    list_save: async ({ callId: id, list, text, from }) => {
      // What the agent added while the user typed stays.
      const [mine, before] = list === "plan" ? [readPlanText(text), readPlanText(from)] : [{ goal: "", topics: text }, { goal: "", topics: from }];
      const old = typedItems(before.topics);
      const call = store.files(id);
      const added = typedItems((list === "plan" ? call.plan.topics : call.nextSteps).map((item) => item.text).join("\n")).filter((item) => !old.includes(item));
      const typed = typedItems(mine.topics);
      const items = [...typed, ...added.filter((item) => !typed.includes(item))];
      if (list === "plan" && items.length > s.maxTopics) throw new Error(`${items.length} topics are too many. Keep ${s.maxTopics} or fewer.`);
      store.editList(id, list, (file) => setItems(mine.goal === before.goal ? file : setGoal(file, mine.goal), items.map((item) => ({ text: item }))));
      changed();
      return { ok: true };
    },
    list_tick: async ({ callId: id, list, number, text, alone, done }) => {
      const call = store.files(id);
      const items = list === "plan" ? call.plan.topics : call.nextSteps;
      // The list can have changed since the page drew it. Of two items with the same words nobody knows then which one was meant.
      const same = items.filter((i) => i.text === text);
      const item = alone ? (same.length === 1 ? same[0] : undefined) : same.find((i) => i.number === number);
      if (item === undefined) return { ok: false };
      store.editList(id, list, (before) => setDone(before, item.number, done));
      changed();
      return { ok: true };
    },
    message_save: async ({ callId: id, text, from }) => {
      const { result } = store.files(id);
      if (result === null || result.message !== from) return { ok: false };
      store.saveResult(id, { ...result, message: text, editedAt: now() });
      changed();
      return { ok: true };
    },
    material_get: async ({ callId: id, path }) => ({ text: store.material(id, path) }),
    feed_get: async ({ callId: id }) => {
      const { threadId: now, prepareId, earlier = [] } = chats[id] ?? {};
      const parts = await Promise.all([...earlier, now, prepareId].map(async (threadId) => {
        if (threadId === undefined) return { messages: [], works: false, failed: null };
        if ((await bb.sdk.threads.list({ threadIds: [threadId], includeHidden: true })).length === 0) return { messages: [], works: false, failed: null };
        const [{ messages, waits, problem }, { status }] = await Promise.all([feed.read(threadId), bb.sdk.threads.get({ threadId })]);
        // An earlier chat of the call shows only what was said there.
        if (earlier.includes(threadId)) return { messages, works: false, failed: null };
        const refused = threadId === now && store.isRefused(id);
        return { messages, works: waits && status !== "idle" && status !== "error", failed: refused ? NO_FILTER : status === "error" ? problem : null };
      }));
      return {
        messages: parts.flatMap((part) => part.messages).sort((a, b) => a.at - b.at),
        works: parts.some((part) => part.works), failed: parts.find((part) => part.failed !== null)?.failed ?? null,
      };
    },
    agent_tell: async ({ callId: id, text }) => {
      await tellAgent(id, text);
      return { ok: true };
    },
    call_start: async ({ callId: id }, context) => {
      // Only the user starts listening. BB gives the page, the CLI and agents one caller kind, so this refuses only other plugins.
      if (context.experimental_caller.kind !== "client") throw new Error("only the user starts listening, on the Calls page");
      return { stretchId: await start(id), people: Math.max(0, ...store.files(id).voices) };
    },
    call_stop: async () => ({ ok: await stopByUser() }),
    line_label: async (label) => ({ ok: labelLine(label) }),
    person_rename: async ({ callId: id, person, name }) => {
      if (!store.files(id).voices.includes(person)) throw new Error("This person is no longer in the text of the call.");
      store.setPerson(id, { person, name, by: "user" });
      changed();
      return { ok: true };
    },
    line_add: async (line) => ({ kept: await addLine(line) }),
    listen_beat: async ({ stretchId, callSound, model, waiting }) => {
      const c = stretch;
      if (c === null || c.stretchId !== stretchId) return { go: false, reason: ended.get(stretchId)?.reason ?? RESTARTED };
      c.lastBeatAt = now();
      c.doubted = false;
      if (c.oneMicrophone === callSound) {
        c.oneMicrophone = !callSound;
        store.addEntry(c.callId, { who: "note", at: now(), text: c.oneMicrophone ? ONE_MICROPHONE : "The others are heard again." });
        changed();
      }
      const heardFrom = `${callSound ? "microphone and call sound" : "microphone only"}, model ${model}`;
      if (c.listener !== heardFrom) {
        c.listener = heardFrom;
        bb.log.info(`call ${c.callId}: ${heardFrom}; ${waiting} phrases wait`);
      }
      return c.stopRequested ? { go: false, reason: "stopped by the user" } : { go: true };
    },
    listen_end: async ({ stretchId, reason }) => {
      await endStretch(reason, stretchId);
      return { ok: true };
    },
    listen_lost: async ({ stretchId }) => {
      if (stretch?.stretchId === stretchId) stretch.doubted = true;
      return { ok: true };
    },
    hint_now: async () => ({ ok: await hintNow() }),
    hint_mark: async ({ callId: id, number, liked, used }) => {
      store.editHints(id, (hints) => hints.map((h): Hint => {
        if (h.number !== number) return h;
        const { liked: likedBefore, usedAt, ...rest } = h;
        const likes = liked === undefined ? likedBefore : liked ?? undefined;
        const usedNow = used === undefined ? usedAt : used ? usedAt ?? now() : undefined;
        return { ...rest, ...(likes === undefined ? {} : { liked: likes }), ...(usedNow === undefined ? {} : { usedAt: usedNow }) };
      }));
      changed();
      return { ok: true };
    },
    dictionary_get: async () => {
      const { text, problem } = store.dictionary();
      if (problem !== null) throw new Error(problem);
      return { text };
    },
    dictionary_save: async ({ text, from }) => ({ ok: store.saveDictionary(text, from) }),
    heard_get: async () => heard,
    settings_get: async () => {
      // A name that is no time zone is an error here, on the page, and not first in the middle of a call.
      stamp(now(), zone());
      return {
        silenceStopMinutes: s.silenceStopMinutes, minHintGapSeconds: s.minHintGapSeconds, maxHintWords: s.maxHintWords, largeHints: s.largeHints,
        heartbeatSeconds: s.heartbeatSeconds, model: s.model, sttModel: s.sttModel, reminderMinutes: s.reminderMinutes, notify: s.notify && s.notifyCommand !== "",
        maxCallMinutes: s.maxCallMinutes, maxTopics: s.maxTopics, notesFolder: s.notesFolder, callsFolder,
        listener: {
          minLoudness: s.minRms / 32768, pauseMs: s.pauseMs, maxPhraseSeconds: s.maxPhraseSeconds, minPhraseSeconds: s.minPhraseSeconds,
          freeModelMinutes: s.freeModelMinutes, stopSeconds: s.stopSeconds, beatSeconds: s.beatSeconds, answerSeconds: s.answerSeconds, lostSeconds: s.lostSeconds, sttRevision: s.sttRevision,
          processorModel: s.processorModel, processorRevision: s.processorRevision, prepareSeconds: s.prepareSeconds,
          encoderPrecision: s.encoderPrecision, decoderPrecision: s.decoderPrecision,
          speechThreads: s.speechThreads, voiceThreads: s.voiceThreads,
          languages: namesIn(s.languages),
        },
      };
    },
  });

  const serve = (path: string, file: string) =>
    bb.http.route("GET", path, () => {
      if (!existsSync(file)) return new Response(`missing on the server: ${basename(file)}`, { status: 404 });
      return new Response(new Uint8Array(readFileSync(file)), {
        headers: { "content-type": file.endsWith(".wasm") ? "application/wasm" : "text/javascript", "cache-control": file.endsWith("worker.js") ? "no-cache" : "public, max-age=31536000, immutable" },
      });
    });
  serve("/speech/worker.js", join(pluginFolder, "speech", "worker.js"));
  bb.http.route("GET", "/mac/Calls.zip", async () => {
    try {
      const file = await macProgram(join(pluginFolder, "mac", "dist", "Calls.zip"), deps.stateFolder, MAC_RELEASE);
      return new Response(new Uint8Array(file), { headers: { "content-type": "application/zip", "content-disposition": 'attachment; filename="Calls.zip"', "cache-control": "no-cache" } });
    } catch (error) {
      warn("Calls for Mac was not given")(error);
      return new Response(message(error), { status: 502 });
    }
  });
  for (const name of RUNTIME_FILES) serve(`/speech/${name}`, join(pluginFolder, "node_modules", "onnxruntime-web", "dist", name));

  bb.cli.register(
    defineCli({
      name: "calls",
      summary: "Prepare a call, see the calls, stop listening. Only the user starts listening, on the Calls page.",
      commands: {
        new: cliCommand({
          summary: "Make the folder of a call and print its path; write topics into its plan.md and research into its materials/",
          options: {
            title: { type: "string", required: true, description: "Who the call is with, as the page shows it" },
            when: { type: "string", description: 'Time of the call, "YYYY-MM-DD HH:MM", in the time zone of the call record' },
            note: { type: "string", description: "Path of the prep note in the folder of prep notes; the call gets a copy" },
          },
          async run({ options: { title, when, note } }) {
            if (when !== undefined && readStamp(when, zone()) === null) return { exitCode: 2, stderr: `"${when}" is no time; write "YYYY-MM-DD HH:MM"` };
            const notesFolder = expandHome(s.notesFolder);
            try {
              if (note !== undefined) store.prepNoteFile(note, notesFolder);
            } catch (error) {
              return { exitCode: 2, stderr: `No call was made: ${message(error)}` };
            }
            const id = await newCall({ title, when: when ?? null, prepNote: note ?? null });
            store.copyPrepNote(id, notesFolder);
            return { exitCode: 0, stdout: store.folder(id) };
          },
        }),
        list: cliCommand({
          summary: "Every call: its state, title and folder",
          options: {},
          async run() {
            const all = (await rows()).sort((a, b) => a.callId.localeCompare(b.callId));
            return { exitCode: 0, stdout: all.map((c) => `${stretch?.callId === c.callId ? "listening" : c.archived ? "archived" : c.heardAt === null ? "planned" : "heard"}\t${c.title}\t${store.folder(c.callId)}`).join("\n") || "No calls yet." };
          },
        }),
        stop: cliCommand({
          summary: "Stop listening",
          options: {},
          run: async () => ({ exitCode: 0, stdout: (await stopByUser()) ? "Stopped." : "Nobody listens now." }),
        }),
        "hint-now": cliCommand({
          summary: "Ask the agent for one hint now",
          options: {},
          run: async () => ({ exitCode: 0, stdout: (await hintNow()) ? "Sent." : "Nobody listens now." }),
        }),
      },
    }),
  );

  for (const { stretchId, callId, startedAt, reason } of await stored(listeningKey, timesSchema, [])) {
    ended.set(stretchId, { reason: reason ?? RESTARTED, callId, startedAt, lineIds: [], lines: [] });
    if (reason !== undefined) continue;
    try {
      const last = store.transcript(callId).at(-1);
      if (last !== undefined && last.who !== "stop") store.addEntry(callId, { who: "stop", at: last.at, text: RESTARTED });
      tell(`Stopped: ${store.files(callId).title} - ${RESTARTED}. To go on, press Continue call.`);
      if (last !== undefined) await askForResult(callId);
    } catch (error) {
      warn("closing the interrupted call failed")(error);
    }
    await saveTimes().catch(warn("the end of listening was not saved"));
    await showOrHideChats(callId);
  }
  for (const { callId } of store.list()) if (afterStop.isBehind(callId)) afterStop.catchUp(callId);

  bb.onDispose(() => {
    stretch = null;
    if (talkTimer !== null) clearTimeout(talkTimer);
  });
}
