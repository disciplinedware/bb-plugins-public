import assert from "node:assert/strict";
import { test } from "node:test";
import { Phraser, type Phrase } from "../listener/phraser";

const RATE = 16000;
const params = { sampleRate: RATE, minLoudness: 0.01, pauseMs: 700, maxPhraseSeconds: 15, minPhraseSeconds: 0.3 };
/** Feeds [loudness, seconds] pieces in chunks of 0.1 s from time 100. */
function cut(pieces: [number, number][]): { phrases: Phrase[]; phraser: Phraser; end: number } {
  const phrases: Phrase[] = [];
  const phraser = new Phraser(params, (p) => phrases.push(p));
  let n = 0;
  for (const [loudness, seconds] of pieces) {
    for (let i = 0; i < Math.round(seconds * 10); i += 1) phraser.feed(new Float32Array(RATE / 10).fill(loudness), 100 + ++n / 10);
  }
  return { phrases, phraser, end: 100 + n / 10 };
}

test("two phrases with a pause between them are cut in two, each with the sound just before it", () => {
  const { phrases } = cut([[0, 1], [0.1, 2], [0, 1], [0.1, 1], [0, 1]]);
  assert.equal(phrases.length, 2);
  assert.ok(Math.abs(phrases[0].start - 100.7) < 0.01, String(phrases[0].start));
  assert.ok(Math.abs(phrases[0].end - 103) < 0.01, "the end is the last word, not the end of the pause");
  assert.ok(Math.abs(phrases[0].samples.length / RATE - (phrases[0].end - phrases[0].start) - 0.7) < 0.11, "the sound goes on for the pause");
  assert.ok(Math.abs(phrases[1].start - 103.7) < 0.31);
});

test("a click is dropped, long speech is cut at the limit, and Stop keeps the phrase in progress", () => {
  assert.equal(cut([[0, 1], [0.1, 0.1], [0, 1]]).phrases.length, 0);
  const long = cut([[0, 1], [0.1, 20]]);
  assert.equal(long.phrases.length, 1);
  assert.ok(long.phrases[0].end - long.phrases[0].start <= 15.11);
  long.phraser.flush();
  assert.equal(long.phrases.length, 2);
});

test("sound that a busy page gets at one moment is cut as if it came on time", () => {
  const phrases: Phrase[] = [];
  const phraser = new Phraser(params, (p) => phrases.push(p));
  for (const [loudness, chunks] of [[0, 5], [0.1, 10], [0, 8]]) for (let i = 0; i < chunks; i += 1) phraser.feed(new Float32Array(RATE / 10).fill(loudness), 100);
  assert.equal(phrases.length, 1);
  assert.ok(Math.abs(phrases[0].end - phrases[0].start - 1.3) < 0.01, "0.3 s of lead and 1 s of speech");
});

test("a phrase that is too long is cut between two words, and its last word stays, however short it is", () => {
  const { phrases } = cut([[0.1, 14.5], [0, 0.2], [0.1, 0.2], [0, 1]]);
  assert.equal(phrases.length, 2);
  const at = phrases[0].samples.length / RATE;
  assert.ok(at >= 14.5 && at <= 14.7, `cut at ${at} s`);
  assert.ok(Math.abs(phrases[1].start - phrases[0].start - at) < 0.001, "the second begins where the first was cut");
  assert.ok(Math.abs(at + phrases[1].samples.length / RATE - 15.6) < 0.11, "no sound is lost");
});
