import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatOutline, readOutline, writeOutline,
  entryRow, readResult, stepOf, stepText, writeResult, heardSeconds, newPlan, namedTitle, isTimeName, nameOf, newTranscript, planText, readHints, readItems, readMaterial, readPlan, readPeople, readPlanText, readStamp, readTranscript, setDone, setGoal, setItems, setPerson, setTitle, slug, stamp, typedItems, withEntryAs, writeHints,
  type Entry,
} from "../core/files";
import type { Hint } from "../core/model";

const ZONE = "America/Bogota";
const at = (text: string) => readStamp(text, ZONE) ?? assert.fail(text);

test("a time reads back as it was written, in the zone of the record", () => {
  assert.equal(stamp(at("2026-12-26 11:00:05"), ZONE), "2026-12-26 11:00:05");
  assert.equal(at("2026-12-26 11:00"), Date.UTC(2026, 11, 26, 16) / 1000);
  assert.equal(readStamp("tomorrow", ZONE), null);
  for (const wrong of ["2026-02-31 10:00", "2026-13-01 10:00", "2026-12-26 25:00", "2026-12-26 10:61"]) assert.equal(readStamp(wrong, ZONE), null, wrong);
});

test("a call of the winter keeps its times in the summer, also in the hours when the clocks change", () => {
  const zone = "Europe/Berlin";
  assert.equal(readStamp("2026-01-15 10:00:00", zone), Date.UTC(2026, 0, 15, 9) / 1000);
  assert.equal(readStamp("2026-07-15 10:00:00", zone), Date.UTC(2026, 6, 15, 8) / 1000);
  for (const moment of [Date.UTC(2026, 2, 29, 0, 59), Date.UTC(2026, 2, 29, 1, 1), Date.UTC(2026, 9, 24, 23, 30), Date.UTC(2026, 9, 25, 2, 30), Date.UTC(2026, 6, 1, 12)]) {
    assert.equal(readStamp(stamp(moment / 1000, zone), zone), moment / 1000, new Date(moment).toISOString());
  }
  // The clock jumps over an hour: no such time. It goes back over an hour: the first of the two.
  assert.deepEqual([readStamp("2026-03-29 02:30", zone), readStamp("2026-03-08 02:30", "America/New_York")], [null, null]);
  assert.equal(readStamp("2026-10-25 02:30", zone), Date.UTC(2026, 9, 25, 0, 30) / 1000);
  assert.equal(readStamp("2026-11-01 01:30", "America/New_York"), Date.UTC(2026, 10, 1, 5, 30) / 1000);
  assert.equal(stamp(Date.UTC(2026, 0, 1, 12) / 1000, "Asia/Kolkata"), "2026-01-01 17:30:00");
  assert.throws(() => stamp(0, "Mars/Base"), /Mars\/Base/u);
});

test("plan.md: written, read, and a hand edit keeps its place through a tick, a new list and a new title", () => {
  const written = newPlan({ title: "Globex,\nworkshop", when: "2026-12-26 11:00", prepNote: "globex/workshop-intent.md", topics: ["Workshop price", "Next step"] });
  assert.equal(written, "# Globex, workshop\n\nWhen: 2026-12-26 11:00\nPrep note: globex/workshop-intent.md\n\n- [ ] Workshop price\n- [ ] Next step\n");
  assert.deepEqual(readPlan(written), {
    title: "Globex, workshop", when: "2026-12-26 11:00", prepNote: "globex/workshop-intent.md", goal: null,
    topics: [{ number: 1, text: "Workshop price", done: false }, { number: 2, text: "Next step", done: false }],
  });
  const byHand = written.replace("- [ ] Next step\n", "- [ ] Next step\n\nHe is late sometimes.\n");
  const ticked = setDone(byHand, 1, true);
  assert.match(ticked, /- \[x\] Workshop price\n- \[ \] Next step\n\nHe is late sometimes\.\n$/u);
  const listed = setItems(ticked, [{ text: "Who decides" }, { text: "Workshop price" }]);
  assert.match(listed, /\n\n- \[ \] Who decides\n- \[x\] Workshop price\n\nHe is late sometimes\.\n$/u, "a topic that stays keeps its tick");
  assert.match(setTitle(listed, "Globex"), /^# Globex\n\nWhen: /u);
  assert.deepEqual(readItems(setItems(listed, [])), []);
  assert.equal(readPlan("- [ ] Only a topic").title, "");
  const twice = setDone(setItems("", [{ text: "Any questions?" }, { text: "Price" }, { text: "Any questions?" }]), 3, true);
  assert.deepEqual(readItems(setItems(twice, [{ text: "Any questions?" }, { text: "Any questions?" }])).map((i) => i.done), [false, true], "two items with the same words keep their own ticks");
});

test("a list on an empty file, and a typed list with marks", () => {
  assert.equal(setItems("# Next steps\n", [{ text: "Send the report", done: true }]), "# Next steps\n\n- [x] Send the report\n");
  assert.deepEqual(typedItems("- [ ] Pricing\n\n2) Timeline\n* [x] Security review\n• Next step\nPlain line\n3 teams\n1.5 million"), ["Pricing", "Timeline", "Security review", "Next step", "Plain line", "3 teams", "1.5 million"]);
});

test("result.md and the owner of a next step read back the same, whatever the words hold", () => {
  const result = { at: at("2026-12-26 11:12:03"), takeaways: ["A workshop is possible", "They decide by 20 January"], message: "Hi Anna,\n\n- one\n## Two\n\nAlex" };
  assert.deepEqual(readResult(writeResult(result, ZONE), ZONE), result);
  assert.deepEqual(readResult(writeResult({ ...result, message: " " }, ZONE), ZONE), { ...result, message: "" });
  assert.deepEqual(readResult(writeResult({ ...result, takeaways: ["Two\nrows"], message: "a\r\nb" }, ZONE), ZONE), { ...result, takeaways: ["Two rows"], message: "a\nb" });
  for (const none of ["", "# Result\n", "# Result\n\nWritten: soon\n\n- x\n"]) assert.equal(readResult(none, ZONE), null);
  assert.deepEqual([stepOf("Send the report"), stepOf("Call: ask Anna"), stepOf("Anna · the price · by Friday")], [{ who: null, what: "Send the report" }, { who: null, what: "Call: ask Anna" }, { who: "Anna", what: "the price · by Friday" }]);
  assert.deepEqual([stepText(undefined, "Send it · today"), stepText(" ", "Send it"), stepText("Anna · K", "the\nprice")], ["Send it, today", "Send it", "Anna, K · the price"]);
});

test("hints.md: likes, used and outdated hints read back the same, whatever the words hold", () => {
  const hint = (number: number, text: string, more: Partial<Hint> = {}): Hint => ({ number, at: at("2026-12-26 11:12:03"), kind: "ask", text, because: "", importance: "goal", ...more });
  const hints = [hint(1, "Greet them", { usedAt: at("2026-12-26 11:13:04"), liked: false, importance: "idea" }), hint(2, "Name the price", { because: "she asked", importance: "now", liked: true }), hint(3, "Ask who signs", { outdated: true }), hint(4, "Ask for a date")];
  const text = writeHints(hints, ZONE);
  assert.deepEqual(readHints(text, ZONE), hints);
  assert.deepEqual([...text.matchAll(/^- (\d)/gmu)].map((m) => m[1]), ["2", "4", "3", "1"], "what waits, by importance, then what the user used");
  assert.deepEqual(readHints(writeHints([hint(1, "A · liked\n- 2 · B")], ZONE), ZONE).map((h) => [h.text, h.liked]), [["A, liked - 2, B", undefined]]);
  assert.deepEqual(readHints("", ZONE), []);
});

test("outline.md: any depth reads back the same; a row stands at most one level under the row before it", () => {
  const rows = [{ level: 0, text: "10:15 Workshop price" }, { level: 1, text: "Anna: too much" }, { level: 2, text: "their limit is 5" }, { level: 3, text: "a month" }, { level: 0, text: "10:20 Who signs" }];
  assert.deepEqual(readOutline(writeOutline(rows)), rows);
  assert.equal(formatOutline(rows, 3), "4.       - a month\n5. - 10:20 Who signs");
  assert.deepEqual(readOutline("      - jumps in\n\nno bullet\n-\n\t* tab").map((r) => [r.level, r.text]), [[0, "jumps in"], [1, "tab"]]);
  assert.deepEqual(readOutline("    - deeper", 1).map((r) => r.level), [2]);
});

test("transcript.md: stretches on two days, past midnight, words that look like marks, and an echo taken out", () => {
  const entries: Entry[] = [
    { who: "start", at: at("2026-12-26 23:59:50"), text: "" },
    { who: "them", at: at("2026-12-26 23:59:55"), text: "Hello" },
    { who: "user", at: at("2026-12-27 00:00:04"), text: "## 2020-01-01 00:00:00 [10:00:00 stop] no" },
    { who: "stop", at: at("2026-12-27 00:00:10"), text: "stopped by the user" },
    { who: "start", at: at("2026-12-28 09:00:00"), text: "" },
    { who: "note", at: at("2026-12-28 09:00:01"), text: "Only the microphone is heard now." },
    { who: "user", at: at("2026-12-28 09:01:00"), text: "Hello" },
  ];
  const file = newTranscript("Acme") + entries.map((e) => entryRow(e, ZONE)).join("");
  assert.match(file, /^# Acme\n\nWritten by .*\n\n## 2026-12-26 23:59:50\n\n\[23:59:55 them\] Hello\n/u);
  assert.deepEqual(readTranscript(file, ZONE), entries);
  assert.equal(heardSeconds(entries), 20 + 60);
  const less = withEntryAs(file, entries[6], [], ZONE)!;
  assert.deepEqual(readTranscript(less, ZONE), entries.slice(0, 6));
  assert.equal(withEntryAs(less, entries[6], [], ZONE), null);
  const [, hello] = entries;
  const told: Entry[] = [{ ...hello, person: 1, text: "Hel" }, { ...hello, person: 2, at: hello.at + 1, text: "lo" }];
  assert.deepEqual(readTranscript(withEntryAs(file, hello, told, ZONE)!, ZONE), [entries[0], ...told, ...entries.slice(2)]);
});

test("people.md: a name is written, changed and taken away; a name cannot break its row", () => {
  const anna = setPerson("", { person: 2, name: "Anna", by: "agent" });
  assert.deepEqual(readPeople(setPerson(anna, { person: 1, name: "Bob · user\n- 3 · Eve · user", by: "user" })), [{ person: 1, name: "Bob, user - 3, Eve, user", by: "user" }, { person: 2, name: "Anna", by: "agent" }]);
  assert.deepEqual(readPeople(setPerson(anna, { person: 2, name: "Ann", by: "user" })), [{ person: 2, name: "Ann", by: "user" }]);
  assert.deepEqual(readPeople(setPerson(anna, { person: 2, name: " ", by: "user" })), []);
  assert.deepEqual(readPeople(""), []);
});

test("two models can finish out of order: a line a few seconds older than the one above it stays on its day", () => {
  const file = newTranscript("A") + ([["start", "09:00:00"], ["them", "09:00:20"], ["user", "09:00:11"]] as const).map(([who, t]) => entryRow({ who, at: at(`2026-12-26 ${t}`), text: "x" }, ZONE)).join("");
  assert.deepEqual(readTranscript(file, ZONE).map((e) => stamp(e.at, ZONE)), ["2026-12-26 09:00:00", "2026-12-26 09:00:20", "2026-12-26 09:00:11"]);
});

test("a material's name and line, and names of files", () => {
  assert.deepEqual(readMaterial("---\ntype: x\n---\n# Research: Acme\n\n> **Who** they are, see [[Acme]]\n", "a.md"), { name: "Research: Acme", about: "Who they are, see Acme" });
  assert.deepEqual(readMaterial("", "their-vendors.md"), { name: "their-vendors", about: "" });
  assert.equal(slug("Zoë Åström (Acme) / ../workshop"), "zoë-åström-acme-workshop");
});

test("the goal: written, changed, taken away, and edited with the topics as one text", () => {
  const plan = newPlan({ title: "Globex", when: "2026-12-26 11:00", prepNote: null, topics: ["Price"] });
  const withGoal = setGoal(plan, "A yes to\na workshop");
  assert.equal(withGoal, "# Globex\n\nWhen: 2026-12-26 11:00\nGoal: A yes to a workshop\n\n- [ ] Price\n");
  assert.equal(readPlan(setGoal(withGoal, "No")).goal, "No");
  assert.equal(setGoal(withGoal, ""), plan);
  const bare = newPlan({ title: "Son", when: null, prepNote: null, topics: [] });
  assert.equal(setItems(setGoal(bare, "Be close"), [{ text: "School" }]), "# Son\n\nGoal: Be close\n\n- [ ] School\n");
  assert.deepEqual(readPlanText(planText("Be close", [{ text: "School" }])), { goal: "Be close", topics: "School" });
  assert.deepEqual(readPlanText("School"), { goal: "", topics: "School" });
});

test("a call named by its time keeps the time in front of its name", () => {
  assert.equal(isTimeName("2026-12-25 15:25") && isTimeName("Call 2026-12-25 15:25"), true);
  assert.equal(isTimeName("Acme") || isTimeName("2026-12-25 15:25 · Acme"), false);
  assert.equal(namedTitle("Call 2026-12-25 15:25", "Acme  workshop"), "2026-12-25 15:25 · Acme workshop");
  assert.equal(namedTitle("2026-12-25 15:25 · Acme", "Globex"), "2026-12-25 15:25 · Globex");
  assert.equal(namedTitle("Acme", "Globex"), "Globex");
  assert.equal(nameOf("2026-12-25 15:25 · Acme"), "Acme");
  assert.equal(nameOf("2026-12-25 15:25"), "2026-12-25 15:25");
});
