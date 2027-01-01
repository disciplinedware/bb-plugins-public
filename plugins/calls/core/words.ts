// The words that wake the agent of a call sooner, one file per language in words/. A new language is a new file and its name in LANGUAGES.
// They only make the agent quicker for common words; what other words mean it finds itself, see `statesSomething` in model.ts.
// A wide net on purpose: a false find costs one silent turn, a missed objection leaves the user without help for half a minute.
import { en } from "./words/en";
import { es } from "./words/es";
import { ru } from "./words/ru";

/** Each entry is a part of a regular expression with the flags i and u; it matches whole words. */
export interface Words {
  /** Short words that can stand before the question word: "and when ...". */
  ands?: readonly string[];
  /** They begin a question. */
  questions?: readonly string[];
  /** They speak of a number, a date or a competitor. */
  numbers?: readonly string[];
  /** Somebody objects, doubts, puts off or makes a sweeping claim. */
  objections?: readonly string[];
  /** Somebody offers something. */
  offers?: readonly string[];
  money?: readonly string[];
  /** The talk is about to end. */
  goodbyes?: readonly string[];
  /** Whole phrases a speech model writes for silence or noise, in lower case. */
  notSpeech?: readonly string[];
}
const LANGUAGES: readonly Words[] = [en, es, ru];

export const all = (list: keyof Words): string[] => LANGUAGES.flatMap((words) => words[list] ?? []);
/** \b is ASCII-only in JavaScript, so word edges are written with \p{L} to work in every alphabet. */
export const anyOf = (list: keyof Words): RegExp => new RegExp(`(?<!\\p{L})(?:${all(list).join("|")})(?!\\p{L})`, "iu");
