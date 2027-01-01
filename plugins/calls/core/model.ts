// The model of a call with no BB in it: lines of a call, when to wake the agent, which hint to show.
import { all, anyOf } from "./words";

export type Speaker = "user" | "them";

/** One phrase of the call, as the listening page reports it. Times are Unix seconds on its computer. */
export interface Line {
  seq: number;
  speaker: Speaker;
  start: number;
  end: number;
  text: string;
  /** What the speech model wrote, before the names of the dictionary came in. */
  heard?: string;
  sttMs: number; // time the speech model took to turn the phrase into text
  /** Who said it, one part after the other. Absent: the user, or not known yet. */
  parts?: readonly LinePart[];
}

/** Who said the parts of a line, in their order: the line is split after so many words. */
export interface LinePart {
  /** Which of the others, by number. */
  person: number;
  start: number;
  words: number;
}
/** What one person said of a line: a row of the text. */
export type Piece = Pick<Line, "speaker" | "start" | "text"> & { person?: number };
/** The line in as many pieces as people said it. */
export function piecesOf({ speaker, start, text, parts }: Line): Piece[] {
  if (parts === undefined) return [{ speaker, start, text }];
  const words = text.split(/\s+/u).filter(Boolean);
  let from = 0;
  return parts.flatMap(({ person, start: at, words: count }, i) => {
    const said = words.slice(from, i + 1 === parts.length ? undefined : from + count).join(" ");
    from += count;
    return said === "" ? [] : [{ speaker, person, start: at, text: said }];
  });
}

/** The label counts the words the speech model wrote, so the line is split there first, and then each person's words get their names. */
export function withLabel(line: Line, parts: readonly LinePart[], spell: (text: string) => string): Line & { parts: LinePart[] } {
  const words = (line.heard ?? line.text).split(/\s+/u).filter(Boolean);
  let from = 0;
  const said = parts.map((part, i) => {
    const own = words.slice(from, i + 1 === parts.length ? undefined : from + part.words).join(" ");
    from += part.words;
    return { part, text: line.heard === undefined ? own : spell(own) };
  });
  return { ...line, text: said.map(({ text }) => text).filter(Boolean).join(" "), parts: said.map(({ part, text }) => ({ ...part, words: text.split(/\s+/u).filter(Boolean).length })) };
}

/** One of the other people. `by`: who gave the name; the user's own name stands above the agent's. */
export interface Person {
  person: number;
  name: string;
  by: "user" | "agent";
}
/** Two voices were heard together. A new time of listening can give the same voice a new number, so its first number alone proves nothing. */
export function areTold(entries: readonly { who: string; person?: number | undefined }[]): boolean {
  let first: number | undefined;
  for (const { who, person } of entries) {
    if (who === "start") first = undefined;
    else if (person !== undefined && person !== (first ??= person)) return true;
  }
  return false;
}
/** What the page calls the other person: "Them" is one voice without a name, or one of several that is not known yet. */
export const personLabel = (person: number | undefined, people: readonly Person[], told: boolean): string =>
  people.find((known) => known.person === person)?.name ?? (told && person !== undefined ? `Person ${person}` : "Them");
/** The mark in a row of the call's text: `them 2`. */
export const whoMark = (who: string, person: number | undefined): string => (person === undefined ? who : `${who} ${person}`);

/** The kinds of hint, in the order the agent's tool lists them. The one list: the server and the page take it from here. */
export const HINT_KINDS = ["reply", "ask", "meaning", "term", "promise", "fact", "warn", "remind"] as const;
export type HintKind = (typeof HINT_KINDS)[number];

/** The place of a hint on the screen, the most important first. now: the user needs it in the next sentence; goal: it moves the talk to its goal; idea: good if there is room. */
export const IMPORTANCES = ["now", "goal", "idea"] as const;
/** What makes a hint urgent. Without one the agent called every hint "now", in small talk too, and the hints came as a stream. */
export const MOMENTS = ["question", "objection", "offer", "money", "goodbye", "mistake"] as const;
export type Importance = (typeof IMPORTANCES)[number];

export interface Hint {
  /** Counts from 1 in the call; the agent and the page name a hint by it. */
  number: number;
  at: number; // Unix seconds on the server when shown
  kind: HintKind;
  text: string;
  because: string;
  importance: Importance;
  /** What the user thinks of it; absent: the user said nothing. */
  liked?: boolean;
  /** Unix seconds when the user said it aloud, did it, or pressed Used: the best sign that it was good. */
  usedAt?: number;
  /** The talk has passed it: it stays in the user's list, at the end. */
  outdated?: true;
}

/** The most important first; of two equal ones the one the user likes, then the newer; what the talk has passed stands at the end. */
export const ranked = (hints: readonly Hint[]): Hint[] =>
  [...hints].sort((a, b) => Number(a.outdated ?? false) - Number(b.outdated ?? false) || IMPORTANCES.indexOf(a.importance) - IMPORTANCES.indexOf(b.importance) || Number(b.liked ?? false) - Number(a.liked ?? false) || b.number - a.number);

/** The hints in the four places the user sees: a used one leaves the others with what the user thinks of it, the last used first. */
export function hintColumns(hints: readonly Hint[]): { new: Hint[]; liked: Hint[]; disliked: Hint[]; used: Hint[] } {
  const waiting = (liked: boolean | undefined) => ranked(hints.filter((h) => h.usedAt === undefined && h.liked === liked));
  return { new: waiting(undefined), liked: waiting(true), disliked: waiting(false), used: hints.filter((h) => h.usedAt !== undefined).sort((a, b) => (b.usedAt ?? 0) - (a.usedAt ?? 0) || b.number - a.number) };
}
/** What the user can still say or do. */
export const openHints = (hints: readonly Hint[]): Hint[] => ranked(hints.filter((h) => h.usedAt === undefined && h.liked !== false && h.outdated === undefined));
/** What the user needed at once is less urgent when the talk has gone on: after a time, or when `next`, a hint for a later moment, comes. */
export const cooled = (hints: readonly Hint[], now: number, nowSeconds: number, next: Importance): Hint[] =>
  hints.map((h) => (h.importance === "now" && (next === "now" || now - h.at > nowSeconds) ? { ...h, importance: "goal" } : h));

/** Why new lines wake the agent.  */
export type Trigger = "question" | "pushback" | "closing" | "offer" | "money" | "term" | "number" | "statement" | "pause" | "heartbeat";
/** The other person said something to answer: one hint for this moment may come at once. */
export const URGENT: readonly Trigger[] = ["question", "pushback", "closing", "offer", "money", "statement"];

export const openItems = <T extends { done: boolean }>(items: readonly T[]): T[] => items.filter((item) => !item.done);

/** A list as the agent and notifyCommand read it: "3. Pricing", with "(done)" after a ticked one. */
export function formatItems(items: readonly { number: number; text: string; done: boolean }[]): string {
  return items.map((item) => `${item.number}. ${item.text}${item.done ? " (done)" : ""}`).join("\n");
}

/**
 * True when the user gets the list of topics not yet discussed: the plan has an open topic and `everyMinutes`
 * have passed since the last reminder, or since the start when there was none.
 */
export function reminderDue(topics: readonly { done: boolean }[], now: number, lastReminderAt: number, everyMinutes: number): boolean {
  return everyMinutes > 0 && openItems(topics).length > 0 && now - lastReminderAt >= everyMinutes * 60;
}

export interface TriggerParams {
  heartbeatSeconds: number;
  maxTurnsPerHour: number;
  /** The least time between two turns when a question or an objection wakes the agent. */
  minTurnGapSeconds: number;
  /** So long nobody speaks before the last lines go to the agent. */
  talkPauseSeconds: number;
}
/** What the pace depends on. Times are Unix seconds on the server. */
export interface Pace {
  now: number;
  /** When listening started. */
  startedAt: number;
  /** When the agent last got lines. */
  lastSendAt: number;
  /** When the last line came. */
  lastLineAt: number;
  turnsLastHour: number;
  /** The other people are heard through the user's microphone too, so any line can be theirs. */
  oneMicrophone: boolean;
}
/** So many quick turns the agent may take ahead of the even pace of `maxTurnsPerHour`. */
const QUICK_TURNS = 10;

/** The name of each kind for the user, on the page and for notifyCommand. */
export const HINT_LABELS: Record<HintKind, string> = { reply: "Say", ask: "Ask", meaning: "They mean", term: "Term", promise: "Promise", fact: "Fact", warn: "Warning", remind: "Still open" };

/** Said to the agent and in transcript.md when the shared sound of the call is missing. */
export const ONE_MICROPHONE = 'Only the microphone is heard now: a line marked "user" can be the user or any other person on the call.';

// The speech model puts "?" after a question. A question word is the sign only in a phrase it left with no punctuation
// at all: "What we do is simple." is a statement. A hyphen ends no word.
const QUESTION_START = new RegExp(`^["«]?(?:(?:${all("ands").join("|")})\\s+)?(?:${all("questions").join("|")})(?![\\p{L}-])`, "iu");
const PUNCTUATION = /[.,!?…;:]/u;
const [NUMBER, PUSHBACK, OFFER, MONEY, CLOSING] = [anyOf("numbers"), anyOf("objections"), anyOf("offers"), anyOf("money"), anyOf("goodbyes")];

/** True when the other person asks a question: a question mark, or a question word that starts an unpunctuated phrase. */
export function asksQuestion(line: Line): boolean {
  if (line.speaker !== "them") return false;
  const text = line.text.trim();
  return text.includes("?") || (!PUNCTUATION.test(text) && QUESTION_START.test(text));
}

/** True when the other person names a number, a price, a date or a competitor. */
export function namesNumber(line: Line): boolean {
  return line.speaker === "them" && (/\d/u.test(line.text) || NUMBER.test(line.text));
}

/** True when the other person objects, doubts, puts off or makes a sweeping claim. */
export function pushesBack(line: Line): boolean {
  return line.speaker === "them" && PUSHBACK.test(line.text.replaceAll("’", "'"));
}

// The moments that pass quickly and bring the most: an offer nobody asked for, money, the end of the talk.
const theySay = (pattern: RegExp) => (line: Line): boolean => line.speaker === "them" && pattern.test(line.text.replaceAll("’", "'"));
export const offers = theySay(OFFER);
export const namesMoney = theySay(MONEY);
export const closes = theySay(CLOSING);

/** True when the other person uses an abbreviation of three capitals or more: the user may not know it. */
export function usesTerm(line: Line): boolean {
  return line.speaker === "them" && /(?<!\p{L})\p{Lu}{3,}(?!\p{L})/u.test(line.text);
}

/** True for a whole thought of the other person, not "yes" or "I see". No list of words knows every objection or offer, so the agent reads each thought soon. */
export const statesSomething = (line: Line): boolean => line.speaker === "them" && (line.text.match(/\p{L}+/gu)?.length ?? 0) >= 4;

/**
 * Decides whether the lines not yet sent wake the agent now. The turns are spread so that the hour's limit lasts the whole hour:
 * a question, an objection, an offer, money, the end of the talk or another whole thought of the other person comes sooner while the
 * agent is not ahead of that pace; the last half of the quick turns is kept for the first five.
 * With one microphone nobody knows who asks, so nothing comes sooner.
 */
export function triggerFor(pending: readonly Line[], pace: Pace, params: TriggerParams): Trigger | null {
  const { now, startedAt, lastSendAt, lastLineAt, turnsLastHour, oneMicrophone } = pace;
  if (pending.length === 0 || turnsLastHour >= params.maxTurnsPerHour) return null;
  const lines = oneMicrophone ? pending.map((line): Line => ({ ...line, speaker: "them" })) : pending;
  const urgent = lines.some(closes) ? "closing" : lines.some(asksQuestion) ? "question" : lines.some(offers) ? "offer" : lines.some(pushesBack) ? "pushback" : lines.some(namesMoney) ? "money" : null;
  const even = 3600 / Math.max(1, params.maxTurnsPerHour - QUICK_TURNS);
  const states = lines.some(statesSomething);
  const quickTurns = urgent !== null ? QUICK_TURNS : states ? QUICK_TURNS / 2 : 0;
  const quick = quickTurns > 0 && !oneMicrophone && turnsLastHour < Math.min(3600, now - startedAt) / even + quickTurns;
  const sinceSend = now - lastSendAt;
  if (sinceSend < (quick ? params.minTurnGapSeconds : even)) return null;
  if (urgent !== null) return urgent;
  if (lines.some(usesTerm)) return "term";
  if (lines.some(namesNumber)) return "number";
  if (states) return "statement";
  if (now - lastLineAt >= params.talkPauseSeconds) return "pause";
  return sinceSend >= params.heartbeatSeconds ? "heartbeat" : null;
}

/**
 * Without headphones the microphone also hears the call app, so a "user" phrase can be the other person's echo.
 * Such a phrase starts within `windowSeconds` of a "them" phrase, while it is still said, and has mostly the same words.
 * Waiting phrases of one person are joined, so an echo can also start far inside a long one; there more must agree,
 * because a person may repeat a few words of the one who still speaks. A phrase with a word of its own between or beside the
 * others' words is an answer: "We do not approve" is no echo of "We approve". The words are compared as they were heard: the
 * dictionary can make two different ones the same.
 */
export function isEcho(line: Line, recent: readonly Line[], windowSeconds: number): boolean {
  if (line.speaker !== "user") return false;
  const own = wordsOf(line);
  const words = new Set(own);
  if (words.size === 0) return false;
  const others = recent.filter((other) => other.speaker === "them" && other.start - line.start <= windowSeconds && line.start < other.end);
  return others.some((other) => {
    const otherWords = new Set(wordsOf(other));
    let same = 0;
    for (const word of words) if (otherWords.has(word)) same += 1;
    return line.start - other.start <= windowSeconds ? same / words.size >= 0.6 : words.size >= 4 && same / words.size >= 0.8;
  }) && addedWords(own, others.flatMap(wordsOf)) === 0;
}

const wordsIn = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const wordsOf = ({ heard, text }: Line): string[] => wordsIn(heard ?? text);

/** How many of the words stand where `others` has none, in the best match with any part of `others`. A misheard word stands in the place of another one, so it is not added. */
function addedWords(words: readonly string[], others: readonly string[]): number {
  type Match = { changes: number; added: number };
  const better = (a: Match, b: Match) => (b.changes - a.changes || b.added - a.added) < 0 ? b : a;
  const after = ({ changes, added }: Match, change: number, add: number): Match => ({ changes: changes + change, added: added + add });
  let row: Match[] = [undefined, ...others].map(() => ({ changes: 0, added: 0 }));
  for (const word of words) {
    const next = [after(row[0], 1, 1)];
    others.forEach((other, i) => next.push([after(next[i], 1, 0), after(row[i + 1], 1, 1)].reduce(better, after(row[i], word === other ? 0 : 1, 0))));
    row = next;
  }
  return row.reduce(better).added;
}

/** Anything that a chat program could make a link of, a bare "example.com" too. */
const LINK_LIKE = /\/\/|\bwww\.|[\p{L}\p{N}-]\.\p{L}{2,}/iu;
/** Endings of files, not of web addresses: "Node.js" is a word. */
const FILE_NAME = /\.(?:js|ts|json|yaml)(?![\p{L}\p{N}./-])/giu;
export const hasAddress = (text: string): boolean => LINK_LIKE.test(text.replace(FILE_NAME, ""));

/** Why a hint is refused, or null when it may be shown. The code, not the model, holds these limits. */
export function refuseHint(text: string, shown: readonly Hint[], now: number, minGapSeconds: number, maxWords: number): string | null {
  const words = text.trim().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return "the hint is empty";
  if (words.length > maxWords) return `the hint has ${words.length} words; the limit is ${maxWords}`;
  if (hasAddress(text)) return "it holds a web address or a word that looks like one; say it in plain words, without the dot";
  const last = shown.at(-1);
  if (last !== undefined && now - last.at < minGapSeconds) {
    return `the last hint was shown ${Math.round(now - last.at)} s ago; the minimum gap is ${minGapSeconds} s`;
  }
  const normal = normalize(text);
  if (shown.some((hint) => normalize(hint.text) === normal)) return "the same hint was already shown";
  return null;
}

function normalize(text: string): string {
  return [...new Set(wordsIn(text))].sort().join(" ");
}

/** Lines as the agent reads them: `[hh:mm:ss them 2] text`. `clock` gives the time of day in the zone of the call's text. */
export function formatLines(lines: readonly Piece[], clock: (at: number) => string): string {
  return lines.map((line) => `[${clock(line.start)} ${whoMark(line.speaker, line.person)}] ${line.text}`).join("\n");
}

function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

/**
 * The speed numbers of the call: speech-to-text time per phrase, and the seconds from the end of the last
 * phrase before a hint to the hint on screen (the clocks of the page's computer and of the server are taken as equal).
 */
export function measured(lines: readonly Line[], hints: readonly Hint[]): string[] {
  const stt = median(lines.map((line) => line.sttMs));
  const delays = hints.flatMap((hint) => {
    const before = lines.filter((line) => line.end <= hint.at).at(-1);
    return before === undefined ? [] : [hint.at - before.end];
  });
  const delay = median(delays);
  return [
    stt === undefined ? "no lines" : `speech to text: median ${Math.round(stt)} ms per phrase over ${lines.length} phrases`,
    delay === undefined ? "no hints" : `hint after the last words: median ${delay.toFixed(1)} s over ${delays.length} hints`,
  ];
}
