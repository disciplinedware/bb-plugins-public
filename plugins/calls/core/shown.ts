// What the page shows of a call's text: the server's entries joined with the page's own newest lines.
import type { Entry } from "./files";
import { ONE_MICROPHONE, personLabel, type Line, type Person } from "./model";

/** Realtime signals: a call or the list of calls changed; something new in the talk with an agent. */
export const CHANGED = "calls-changed";
export const TALKED = "calls-talked";

/**
 * As a rule only the newest rows change: an echo leaves, and who said a line comes some seconds after it. So the page asks
 * again for this many last ones and keeps the rest. After a change further back the server gives all of them (`edition`).
 */
export const ROWS_AGAIN = 120;
export const askFrom = (have: readonly unknown[]): number => Math.max(0, have.length - ROWS_AGAIN);
/** `given` are the server's entries from number `from` on; the ones before it stay as the page has them. */
export const joined = (have: readonly Entry[], from: number, given: readonly Entry[]): Entry[] => [...have.slice(0, from), ...given];

export { harmless } from "../filter/plain.mjs";

type Said = Pick<Line, "speaker" | "start" | "text">;
/** By speaker and second, never by the words: the dictionary changes them, and the first row of a line that two people said holds only a part. */
const same = (own: Said, entry: Entry) => entry.who === own.speaker && entry.at === Math.floor(own.start);
/** This window's own lines that the file does not have yet. They go to the server in this order, so all up to the last one found are there or were dropped as an echo. */
export function notListed<T extends Said>(own: readonly T[], entries: readonly Entry[]): T[] {
  const newest = entries.slice(-2 * ROWS_AGAIN);
  return own.slice(own.map((line) => newest.some((entry) => same(line, entry))).lastIndexOf(true) + 1);
}

/** What stands left of a row's words. */
export interface RowHead {
  /** How the page calls this speaker; null: one microphone hears everybody, so nobody knows who spoke. */
  label: string | null;
  /** The page asks for a name. */
  unnamed: boolean;
  /** Others are known by name or number, and this speaker is not. */
  unknown: boolean;
  /** The label and the time stand in this row; without them the speaker of the row above goes on. */
  named: boolean;
  timed: boolean;
  /** Space above. It depends only on what is known at once, so no row moves when it becomes known who said a line. */
  apart: boolean;
}
export type RowOf = Entry & RowHead;
/**
 * Each entry with the head of its row. Who said a line comes some seconds after the line, or never: until then a grey "Them"
 * stands beside the people who are known. The page guesses no name.
 * `alone`: this window hears one microphone now; it knows that before the note in the text says so.
 */
export function toRows(entries: readonly Entry[], alone: boolean, people: readonly Person[], told: boolean): RowOf[] {
  let oneMicrophone = false;
  let last: RowOf | undefined;
  const lastStart = entries.map((entry) => entry.who).lastIndexOf("start");
  return entries.map((entry, i) => {
    if (entry.who === "start") oneMicrophone = alone && i === lastStart;
    if (entry.who === "note") oneMicrophone = entry.text === ONE_MICROPHONE;
    const { person } = entry;
    const label = oneMicrophone ? null : entry.who === "them" ? personLabel(person, people, told) : "You";
    const unknown = entry.who === "them" && person === undefined && (told || people.length > 0);
    const apart = last?.who !== entry.who || Math.floor(last.at / 60) !== Math.floor(entry.at / 60);
    const named = label !== null && (apart || unknown || last?.label !== label || (told && last?.person !== person));
    const unnamed = told && person !== undefined && !people.some((known) => known.person === person);
    last = { ...entry, label, unnamed, unknown, named, timed: apart || (named && !unknown), apart };
    return last;
  });
}
/** The head of the row of words that `speaker` says right now, below `rows`. */
export function headOf(speaker: Line["speaker"], rows: readonly Entry[], alone: boolean, people: readonly Person[], told: boolean): RowHead {
  const { label, unnamed, unknown } = toRows([...rows, { who: speaker, at: 0, text: "" }], alone, people, told).at(-1)!;
  return { label, unnamed, unknown, named: label !== null, timed: true, apart: true };
}
