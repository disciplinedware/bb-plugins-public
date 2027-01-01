// What the page and the server say to each other.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { HINT_KINDS, IMPORTANCES } from "./core/model";

const hintSchema = z.object({ number: z.number(), at: z.number(), kind: z.enum(HINT_KINDS), text: z.string(), because: z.string(), importance: z.enum(IMPORTANCES), liked: z.boolean().optional(), usedAt: z.number().optional(), outdated: z.literal(true).optional() });
const itemSchema = z.object({ number: z.number(), text: z.string(), done: z.boolean() });
const summarySchema = z.object({
  callId: z.string(), title: z.string(), when: z.string().nullable(), heardAt: z.number().nullable(), heardSeconds: z.number(), hints: z.number(), materials: z.number(), archived: z.boolean(),
});
export type CallRow = z.infer<typeof summarySchema>;
/** The call that is listened to now. */
export const listeningSchema = z.object({ callId: z.string(), stretchId: z.string(), startedAt: z.number(), agentProblem: z.string().optional() });
const callViewSchema = summarySchema.extend({
  goal: z.string().nullable(),
  topics: z.array(itemSchema),
  nextSteps: z.array(itemSchema),
  /** What the user has from the call; the promises are the next steps. Null: not written yet. */
  result: z.object({ at: z.number(), takeaways: z.array(z.string()), message: z.string(), editedAt: z.number().optional(), /** The call has words it does not know. */ outdated: z.boolean() }).nullable(),
  hintList: z.array(hintSchema),
  /** What was discussed, in the order of the talk; level 0 is a theme. */
  outline: z.array(z.object({ level: z.number(), text: z.string() })),
  materialList: z.array(z.object({ path: z.string(), name: z.string(), about: z.string() })),
  /** Rows of the text from number `from` on. */
  entries: z.array(z.object({ who: z.enum(["user", "them", "start", "stop", "note"]), person: z.number().optional(), at: z.number(), text: z.string() })),
  from: z.number(),
  /** It changes when rows far back do; "edition" of call_get. */
  edition: z.number(),
  /** The names of the others; `told`: the text knows more than one voice. */
  people: z.array(z.object({ person: z.number(), name: z.string(), by: z.enum(["user", "agent"]) })),
  told: z.boolean(),
  /** The chat the user talks with now: of the preparing agent before the first Start, then of the call's agent. */
  threadId: z.string().nullable(),
  folder: z.string(),
});
export type CallView = z.infer<typeof callViewSchema>;
/** When each stream last gave a line. Absent: not heard yet. */
export const heardSchema = z.object({ microphoneAt: z.number().optional(), callSoundAt: z.number().optional() });
export type Heard = z.infer<typeof heardSchema>;
const settingsViewSchema = z.object({
  silenceStopMinutes: z.number(), maxCallMinutes: z.number(), maxTopics: z.number(), reminderMinutes: z.number(), notify: z.boolean(),
  minHintGapSeconds: z.number(), maxHintWords: z.number(), largeHints: z.number(), heartbeatSeconds: z.number(), writeResult: z.boolean(), sttModel: z.string(),
  notesFolder: z.string(), callsFolder: z.string(),
  /** What the page's listener needs to record and to turn speech into text. */
  listener: z.object({
    minLoudness: z.number(), pauseMs: z.number(), maxPhraseSeconds: z.number(), minPhraseSeconds: z.number(), stopSeconds: z.number(), freeModelMinutes: z.number(),
    beatSeconds: z.number(), answerSeconds: z.number(), lostSeconds: z.number(), sttRevision: z.string(), processorModel: z.string(), processorRevision: z.string(), prepareSeconds: z.number(), encoderPrecision: z.string(), decoderPrecision: z.string(),
    languages: z.array(z.string()),
    /** For the Mac program. */
    speechThreads: z.number(), voiceThreads: z.number(),
  }),
});
export type SettingsView = z.infer<typeof settingsViewSchema>;
/** Which agent of a call. call: gets the words of the call and gives the hints. prepare: works with the user before it. */
const role = z.enum(["call", "prepare"]);
export type Role = z.infer<typeof role>;
/** What an agent runs on. An empty value: the default of BB. */
const agentChoiceSchema = z.object({ providerId: z.string(), model: z.string(), reasoningLevel: z.string(), /** The speed, such as BB's Fast mode. */ serviceTier: z.string(), profile: z.string() });
export type AgentChoice = z.infer<typeof agentChoiceSchema>;
/** What a new chat of this agent would run on. `chosen`: the user chose it here. `profiles`: the ones the provider offers. `problem`: why BB names no model. */
const agentViewSchema = agentChoiceSchema.extend({ chosen: z.boolean(), profiles: z.array(z.object({ id: z.string(), label: z.string() })), hostId: z.string(), problem: z.string().nullable() });
export type AgentView = z.infer<typeof agentViewSchema>;
const feedSchema = z.object({
  messages: z.array(z.object({ id: z.string(), at: z.number(), who: z.enum(["user", "agent"]), text: z.string() })),
  /** The agent works on the user's last message. */
  works: z.boolean(),
  /** What BB says about the failure of the agent; null: it did not fail. */
  failed: z.string().nullable(),
});
export type Feed = z.infer<typeof feedSchema>;

const callId = z.string().min(1).max(200);
const typed = z.string().trim().min(1).max(20000);
const personNumber = z.number().int().min(1).max(999);
const ok = z.object({ ok: z.boolean() });
export const rpcContract = defineRpcContract({
  calls_list: { input: z.null(), output: z.object({ calls: z.array(summarySchema), listening: listeningSchema.nullable() }) },
  /** `from`: the page has the rows before this number, as they were in this `edition`. In another edition it gets all rows. */
  call_get: { input: z.object({ callId, from: z.number().int().min(0), edition: z.number() }), output: z.object({ call: callViewSchema }) },
  call_new: { input: z.object({ title: z.string().trim().max(200) }), output: z.object({ callId: z.string() }) },
  call_rename: { input: z.object({ callId, title: z.string().trim().min(1).max(200) }), output: ok },
  /** The user's own name for one of the others; an empty one takes the name away. */
  person_rename: { input: z.object({ callId, person: personNumber, name: z.string().trim().max(60) }), output: ok },
  call_archive: { input: z.object({ callId, archived: z.boolean() }), output: ok },
  /** The list as the user typed it, one item per line; an item that stays keeps its tick. `from`: the list as it stood when the user began. */
  list_save: { input: z.object({ callId, list: z.enum(["plan", "next-steps"]), text: z.string().max(20000), from: z.string().max(20000) }), output: ok },
  /** `alone`: no other item had these words when the user clicked, so the words find it also after the list moved. */
  list_tick: { input: z.object({ callId, list: z.enum(["plan", "next-steps"]), number: z.number().int(), text: z.string(), alone: z.boolean(), done: z.boolean() }), output: ok },
  /** The user's own words in the message to the others. `from`: the message as it stood when the user began; ok false: it is another one now. */
  message_save: { input: z.object({ callId, text: z.string().max(20000), from: z.string().max(20000) }), output: ok },
  material_get: { input: z.object({ callId, path: z.string().max(300) }), output: z.object({ text: z.string() }) },
  feed_get: { input: z.object({ callId }), output: feedSchema },
  agent_tell: { input: z.object({ callId, text: typed }), output: ok },
  /** `people`: the highest number that a person has in the text so far. */
  call_start: { input: z.object({ callId }), output: z.object({ stretchId: z.string(), people: z.number() }) },
  call_stop: { input: z.null(), output: ok },
  /** One recognized phrase from the page that listens. A repeated `id` is kept once; `kept` false: an echo of the other person. */
  line_add: {
    input: z.object({
      stretchId: z.string(), id: z.number().int().positive(), speaker: z.enum(["user", "them"]), start: z.number(), end: z.number(),
      text: z.string().min(1).max(4000), sttMs: z.number(),
    }),
    output: z.object({ kept: z.boolean() }),
  },
  /** Who of the others said a line that came before: it is split after so many words of each part. */
  line_label: {
    input: z.object({ stretchId: z.string(), id: z.number().int().positive(), parts: z.array(z.object({ person: personNumber, start: z.number(), words: z.number().int().positive() })).min(1).max(100) }),
    output: ok,
  },
  /** The page that listens is alive; `go` false: stop recording, for `reason`. */
  listen_beat: {
    input: z.object({ stretchId: z.string(), callSound: z.boolean(), model: z.string().max(200), waiting: z.number() }),
    output: z.object({ go: z.boolean(), reason: z.string().optional() }),
  },
  listen_end: { input: z.object({ stretchId: z.string(), reason: z.string().min(1).max(300) }), output: ok },
  /** A page lost its link to the program that listens. The listening ends only when the program's heartbeat stays away too. */
  listen_lost: { input: z.object({ stretchId: z.string() }), output: ok },
  hint_now: { input: z.null(), output: ok },
  hint_mark: { input: z.object({ callId, number: z.number().int(), liked: z.boolean().nullable().optional(), used: z.boolean().optional() }), output: ok },
  /** How names are spelled in the text of all calls (core/dictionary.ts). `from`: the text as it stood when the user began; ok false: somebody changed it meanwhile. */
  dictionary_get: { input: z.null(), output: z.object({ text: z.string() }) },
  dictionary_save: { input: z.object({ text: z.string().max(100000), from: z.string().max(100000) }), output: ok },
  heard_get: { input: z.null(), output: heardSchema },
  settings_get: { input: z.null(), output: settingsViewSchema },
  agents_get: { input: z.null(), output: z.object({ call: agentViewSchema, prepare: agentViewSchema }) },
  /** `choice` null: back to the default of BB. */
  agents_save: { input: z.object({ role, choice: agentChoiceSchema.nullable() }), output: ok },
});
