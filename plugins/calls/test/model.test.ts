import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { asksQuestion, namesNumber, cooled, formatLines, hintColumns, isEcho, openHints, ranked, refuseHint, reminderDue, triggerFor, type Hint, type Line } from "../core/model";

const line = (seq: number, speaker: Line["speaker"], start: number, text: string): Line => ({ seq, speaker, start, end: start + 2, text, sttMs: 900 });
const params = { heartbeatSeconds: 90, maxTurnsPerHour: 60, minTurnGapSeconds: 5, talkPauseSeconds: 1000 };
/** Late in the first hour, so the agent is not ahead of its pace unless `turns` says so. */
const wakes = (lines: readonly Line[], now: number, lastSendAt: number, turnsLastHour: number, oneMicrophone = false) =>
  triggerFor(lines, { now, startedAt: now - 3000, lastSendAt, lastLineAt: now, turnsLastHour, oneMicrophone }, params);

test("a question is a question mark, or a question word that starts a phrase with no punctuation", () => {
  const asks = (text: string, speaker: Line["speaker"] = "them") => asksQuestion(line(1, speaker, 0, text));
  assert.equal(asks("What would the workshop cost us?"), true);
  assert.equal(asks("and when can you start"), true, "the speech model left no punctuation");
  for (const statement of [
    "What we do is simple.",
    "When we started, it was hard.",
    "That's what we do.",
  ]) {
    assert.equal(asks(statement), false, statement);
  }
  assert.equal(asks("We have 3 teams"), false);
  assert.equal(asks("What do you think?", "user"), false, "the user's own question does not trigger");
});

test("a number wakes the agent, but only a question gives its answer the gap exemption", () => {
  assert.equal(namesNumber(line(1, "them", 0, "We have 3 people in the team.")), true);
  assert.equal(namesNumber(line(1, "them", 0, "That sounds good")), false);
  assert.equal(wakes([line(1, "them", 100, "How do you price it?")], 105, 100, 0), "question");
  assert.equal(wakes([line(1, "them", 100, "We have 3 teams")], 180, 100, 0), "number");
  assert.equal(wakes([line(1, "them", 100, "I think that this is good.")], 105, 100, 0), "statement");
});

test("with one microphone for everybody a question or a number in any line wakes the agent", () => {
  assert.equal(wakes([line(1, "user", 100, "What does the workshop cost?")], 105, 100, 0), null);
  assert.equal(wakes([line(1, "user", 100, "What does the workshop cost?")], 180, 100, 0, true), "question");
  assert.equal(wakes([line(1, "user", 100, "We have 3 teams")], 180, 100, 0, true), "number");
});

test("other lines wait for the heartbeat; nothing pending sends nothing", () => {
  const pending = [line(1, "them", 100, "That sounds good")];
  assert.equal(wakes(pending, 150, 100, 0), null);
  assert.equal(wakes(pending, 190, 100, 0), "heartbeat");
  assert.equal(wakes([], 1000, 0, 0), null);
});

test("the hourly cap stops every trigger", () => {
  assert.equal(wakes([line(1, "them", 100, "How much?")], 105, 0, 60), null);
});

test("an echo of the other person on the microphone is detected, a real answer is not", () => {
  const them = line(1, "them", 100, "What would the workshop cost us for three teams?");
  assert.equal(isEcho(line(2, "user", 100.1, "What would the workshop cost us for three teams"), [them], 2), true);
  assert.equal(isEcho(line(2, "user", 108, "What would the workshop cost us for three teams"), [them], 2), false, "outside the window");
  assert.equal(isEcho(line(2, "user", 101, "About ten thousand a month"), [them], 2), false);
  assert.equal(isEcho({ ...line(4, "user", 101.2, "By Friday"), end: 102 }, [{ ...line(3, "them", 100, "By Friday?"), end: 101 }], 2), false, "an answer that repeats a short question");
});

test("hints: word limit, gap, no repeats", () => {
  const shown: Hint[] = [{ number: 1, at: 100, kind: "ask", text: "Ask who signs the contract", because: "", importance: "goal" }];
  assert.equal(refuseHint("Ask about the budget", shown, 140, 30, 12), null);
  assert.match(refuseHint("Ask about the budget", shown, 110, 30, 12) ?? "", /minimum gap/u);
  assert.match(refuseHint("the contract signs who ask", shown, 200, 30, 12) ?? "", /already shown/u);
  assert.match(refuseHint("one two three four five six seven eight nine ten eleven twelve thirteen", [], 0, 30, 12) ?? "", /13 words/u);
  assert.match(refuseHint("   ", [], 0, 30, 12) ?? "", /empty/u);
});

test("open hints stand by importance, among equals the newest first", () => {
  const hint = (number: number, importance: Hint["importance"]): Hint => ({ number, at: number, kind: "ask", text: `${number}`, because: "", importance });
  assert.deepEqual(ranked([hint(1, "goal"), hint(2, "idea"), hint(3, "now"), hint(4, "goal")]).map((h) => h.number), [3, 4, 1, 2]);
});

test("each hint stands in one column: a used one keeps the user's like or dislike, the last used first", () => {
  const hint = (number: number, more: Partial<Hint> = {}): Hint => ({ number, at: number, kind: "ask", text: `${number}`, because: "", importance: "goal", ...more });
  const hints = [hint(1, { usedAt: 50, liked: false }), hint(2, { liked: true }), hint(3, { liked: false }), hint(4, { usedAt: 40, liked: true }), hint(5, { outdated: true, importance: "now" }), hint(6, { importance: "idea" })];
  const { new: fresh, liked, disliked, used } = hintColumns(hints);
  assert.deepEqual([fresh, liked, disliked, used].map((column) => column.map((h) => h.number)), [[6, 5], [2], [3], [1, 4]]);
  assert.deepEqual(openHints(hints).map((h) => h.number), [2, 6]);
  assert.deepEqual(cooled([hint(7, { importance: "now" })], 98, 90, "goal").map((h) => h.importance), ["goal"]);
  assert.deepEqual(cooled([hint(7, { importance: "now" }), hint(8, { importance: "idea" })], 10, 90, "now").map((h) => h.importance), ["goal", "idea"], "a hint for a new moment takes the place");
  assert.deepEqual(ranked([hint(1, { liked: true }), hint(2), hint(3, { importance: "now" })]).map((h) => h.number), [3, 1, 2], "of two equal ones the one the user likes");
});

test("an offer, money and the end of the talk wake the agent at once; the user's own words do not", () => {
  const says = (text: string, speaker: Line["speaker"] = "them") => wakes([line(1, speaker, 990, text)], 1000, 990, 0);
  for (const [text, why] of [
    ["I can introduce you to our head of risk", "offer"], ["I know some people who need this", "offer"],
    ["The budget is closed", "money"],
    ["I have to run, sorry", "closing"], ["Any questions?", "question"],
  ] as const) assert.equal(says(text), why, text);
  assert.equal(says("I can introduce you to our head of risk", "user"), null);
  assert.equal(says("We grew up near the sea"), "statement");
});

test("lines show the time of day", () => {
  assert.equal(formatLines([line(1, "them", Date.UTC(2026, 11, 10, 22, 4, 31) / 1000, "Hello")], (at) => new Date(at * 1000).toISOString().slice(11, 19)), "[22:04:31 them] Hello");
});

test("speech/worker.js is built from the current listener/speech-worker.ts", () => {
  const built = readFileSync(new URL("../speech/worker.js", import.meta.url), "utf8");
  const fresh = execFileSync("node", ["scripts/build-speech.mjs", "--print"], { cwd: new URL("..", import.meta.url), encoding: "utf8", maxBuffer: 1e8 });
  assert.ok(built === fresh, "run npm run build-speech");
});

test("the open topics are reminded only after the interval and only while one is open", () => {
  const topics = [{ done: true }, { done: false }];
  assert.equal(reminderDue(topics, 1000, 500, 10), false);
  assert.equal(reminderDue(topics, 1100, 500, 10), true);
  assert.equal(reminderDue([topics[0]], 1100, 500, 10), false, "all covered");
  assert.equal(reminderDue(topics, 1100, 500, 0), false, "0 turns reminders off");
});

test("an echo of one sentence inside a long phrase of the other person is found, a short answer in it is not", () => {
  const long: Line = { seq: 1, speaker: "them", start: 100, end: 120, text: "First sentence here. The second sentence follows now.", sttMs: 1 };
  const own = (text: string): Line => ({ seq: 2, speaker: "user", start: 110, end: 114, text, sttMs: 1 });
  assert.equal(isEcho(own("The second sentence follows now."), [long], 2), true);
  assert.equal(isEcho(own("The second sentence?"), [{ ...long, end: 105 }], 2), false);
});

test("an answer that repeats the other person's words and adds one of its own is no echo; a misheard word is", () => {
  const says = (them: string, user: string) => isEcho(line(2, "user", 100.5, user), [line(1, "them", 100, them)], 2);
  for (const [them, user] of [["We agree to Friday", "We do not agree to Friday"], ["Estamos de acuerdo con este precio", "No estamos de acuerdo con este precio"], ["So we go with the second option", "So we go with the second option then, yes?"]])
    assert.equal(says(them, user), false, user);
  assert.equal(says("The workshop starts in the first week of May", "the workshop stars in the first week of May"), true);
  const two = [line(1, "them", 100, "We will send it today"), line(3, "them", 101, "and call you on Monday")];
  assert.equal(isEcho(line(2, "user", 100.2, "We will send it today and call"), two, 2), true, "an echo of two lines");
});

test("an objection wakes the agent at once; plain agreement does not", () => {
  for (const text of ["I'm not convinced this fits a bank.", "We don’t need another tool.", "You are too small for us.", "It didn't work on our scans.", "Send me some materials and we will get back to you."])
    assert.equal(wakes([line(1, "them", 100, text)], 105, 100, 0), "pushback", text);
  for (const text of ["That sounds good, go on."]) assert.equal(wakes([line(1, "them", 100, text)], 105, 100, 0), "statement", text);
  assert.equal(wakes([line(1, "them", 100, "Our MRM team must look at it.")], 180, 100, 0), "term");
  assert.equal(wakes([line(1, "user", 100, "It is not too late, never worry.")], 105, 100, 0), null);
});

test("the turns last the whole hour: a question passes at once, and with one microphone everything keeps the even pace", () => {
  const live = { heartbeatSeconds: 30, maxTurnsPerHour: 240, minTurnGapSeconds: 5, talkPauseSeconds: 6 };
  const hour = (oneMicrophone: boolean) => {
    const sent: number[] = [];
    let pending: Line[] = [];
    for (let now = 0; now < 7200; now += 1) {
      if (now % 3 === 0) pending.push(line(now, "them", now, "How do you price it?"));
      const turnsLastHour = sent.filter((at) => now - at < 3600).length;
      if (triggerFor(pending, { now, startedAt: 0, lastSendAt: sent.at(-1) ?? 0, lastLineAt: now, turnsLastHour, oneMicrophone }, live) === null) continue;
      sent.push(now);
      pending = [];
    }
    return sent.map((at, i) => at - (sent[i - 1] ?? 0));
  };
  const both = hour(false);
  assert.equal(both[0], 5, "a question does not wait");
  assert.ok(Math.max(...both) < 60, `no long silence: ${Math.max(...both)} s`);
  const one = hour(true);
  assert.ok(Math.min(...one) >= 15 && Math.max(...one) <= 17, "one microphone: every line can be a question, so none hurries");
});

test("a whole thought of the other person in any words reaches the agent soon, a short answer waits; the last quick turns are for a question", () => {
  const live = { heartbeatSeconds: 30, maxTurnsPerHour: 240, minTurnGapSeconds: 5, talkPauseSeconds: 6 };
  const at = (now: number, speaker: Line["speaker"], text: string, turnsLastHour = 1) => triggerFor([line(1, speaker, 100, text)], { now, startedAt: 0, lastSendAt: 100, lastLineAt: now, turnsLastHour, oneMicrophone: false }, live);
  for (const text of ["The last contractor left us with a bad taste.", "I could put you in touch with our lawyer."]) assert.deepEqual([at(104, "them", text), at(105, "them", text), at(110, "them", text, 13), at(116, "them", text, 13)], [null, "statement", null, "statement"], text);
  assert.equal(at(110, "them", "How do you price it?", 13), "question");
  assert.equal(at(116, "them", "Yes, clear."), null);
  assert.equal(at(116, "user", "The last contractor left us with a bad taste."), null);
});

test("the last lines go to the agent when the talk pauses", () => {
  const live = { heartbeatSeconds: 30, maxTurnsPerHour: 240, minTurnGapSeconds: 5, talkPauseSeconds: 6 };
  const pace = { startedAt: 0, lastSendAt: 100, turnsLastHour: 1, oneMicrophone: true };
  assert.equal(triggerFor([line(1, "user", 118, "That was fun.")], { ...pace, now: 120, lastLineAt: 118 }, live), null);
  assert.equal(triggerFor([line(1, "user", 118, "That was fun.")], { ...pace, now: 124, lastLineAt: 118 }, live), "pause");
});
