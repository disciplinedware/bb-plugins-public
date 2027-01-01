// The trigger words of the languages beside English; the English ones are in model.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { asksQuestion, triggerFor, type Line } from "../core/model";

const line = (text: string): Line => ({ seq: 1, speaker: "them", start: 990, end: 991, text, sttMs: 1 });
const wakes = (text: string) =>
  triggerFor([line(text)], { now: 1000, startedAt: 0, lastSendAt: 990, lastLineAt: 1000, turnsLastHour: 0, oneMicrophone: false }, { heartbeatSeconds: 60, maxTurnsPerHour: 60, minTurnGapSeconds: 5, talkPauseSeconds: 60 });
const check = (cases: readonly (readonly [string, string])[]) => {
  for (const [text, why] of cases) assert.equal(wakes(text), why, text);
};

test("Spanish", () => {
  check([["cuándo podemos empezar", "question"], ["y cuánto tarda", "question"], ["No estoy seguro de que nos sirva", "pushback"], ["Ya tenemos un sistema.", "pushback"], ["Puedo presentarte a nuestra directora", "offer"], ["El presupuesto está cerrado", "money"], ["Bueno, me tengo que ir", "closing"], ["Crecimos cerca del mar", "statement"]]);
});

test("Russian", () => {
  check([
    ["сколько это стоит", "question"], ["а когда вы сможете начать", "question"], ["Хорошо. А когда вы сможете начать?", "question"],
    ["Это слишком дорого для нас.", "pushback"], ["Я не уверен, что нам это подойдёт.", "pushback"], ["У нас уже есть такая система.", "pushback"], ["На наших сканах они не работали.", "pushback"], ["Все так говорят.", "pushback"], ["Мы подумаем и вернёмся к вам.", "pushback"],
    ["Могу тебя познакомить с ними", "offer"], ["Я пришлю отчёт", "offer"], ["Билет стоит двести рублей", "money"], ["Осталось тридцать рублей", "money"],
    ["Слушай, мне пора", "closing"], ["Всё, извини, убегаю.", "closing"], ["Ладно, пока.", "closing"], ["Да, это хорошо, давайте дальше.", "statement"],
  ]);
  for (const text of ["Я думаю, что это хорошо.", "Как бы да.", "Что касается бюджета, мы решим в январе.", "Когда мы запускали, было сложно.", "Где-то в марте начнём", "Кто-то из команды посмотрит", "Какой-то у нас был пилот"]) assert.equal(asksQuestion(line(text)), false, text);
});
