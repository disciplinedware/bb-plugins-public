// Runs the listener in Chrome on sound files: node test/browser/run.mjs <microphone.wav> [seconds] [tab.wav]
// With a tab file, a second tab plays it and is shared, as in a call. Chrome's fake microphone would replace the sound of
// that tab too, so the microphone then comes from the page (page.ts).
// A text file beside a sound file (speech.wav.txt) holds its words: the run fails when the text has other words.
// Downloads the real models. Needs playwright-core, esbuild and onnxruntime-web installed, and Chrome.
import { once } from "node:events";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";

/** Share of words the model may mishear, for example a number written in digits. */
const MOST_WRONG_WORDS = 0.05;
/** The fewest words to put in, take out or change to make one text of the other. A sound file that starts again is written again, so what comes after its end counts not. */
function wrongWords(spoken, written) {
  let row = written.map((_, i) => i + 1);
  row.unshift(0);
  for (const [i, word] of spoken.entries()) {
    const next = [i + 1];
    for (const [j, other] of written.entries()) next.push(Math.min(row[j] + (word === other ? 0 : 1), row[j + 1] + 1, next[j] + 1));
    row = next;
  }
  return Math.min(...row);
}
const [microphone, seconds = "60", tab] = process.argv.slice(2);
const { outputFiles } = await build({ entryPoints: ["test/browser/page.ts"], bundle: true, format: "esm", target: "es2022", write: false });
const server = createServer((request, response) => {
  const name = basename(new URL(request.url, "http://x").pathname);
  const send = (type, body) => response.writeHead(200, { "content-type": type }).end(body);
  if (name === "worker.js") return send("text/javascript", readFileSync("speech/worker.js"));
  if (name.startsWith("ort-wasm")) return send(name.endsWith(".wasm") ? "application/wasm" : "text/javascript", readFileSync(`node_modules/onnxruntime-web/dist/${name}`));
  if (name === "microphone.wav") return send("audio/wav", readFileSync(microphone));
  if (name === "tab.wav") return send("audio/wav", readFileSync(tab));
  if (name === "call") return send("text/html", '<title>CALL TAB</title><audio src="/tab.wav" autoplay></audio>');
  if (name === "page.js") return send("text/javascript", outputFiles[0].text);
  return send("text/html", '<script type="module" src="/page.js"></script>');
}).listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}/`;
const setting = (key) => new RegExp(`${key}: \\{[^}]*?default: ("[^"]*"|[\\d.]+)`).exec(readFileSync("server.ts", "utf8"));
const value = (key) => { const found = setting(key); if (!found) throw new Error(`no default for ${key} in server.ts`); return JSON.parse(found[1]); };
const options = {
  workerUrl: `${origin}worker.js`, prepareSeconds: value("prepareSeconds"), freeModelMinutes: value("freeModelMinutes"), minLoudness: value("minRms") / 32768, pauseMs: value("pauseMs"), maxPhraseSeconds: value("maxPhraseSeconds"), minPhraseSeconds: value("minPhraseSeconds"),
  withCallSound: tab !== undefined, maxMinutes: 10, stopSeconds: value("stopSeconds"), beatSeconds: value("beatSeconds"), answerSeconds: value("answerSeconds"), lostSeconds: value("lostSeconds"),
  speech: { runtimeUrl: origin, model: value("sttModel"), revision: value("sttRevision"), processorModel: value("processorModel"), processorRevision: value("processorRevision"), encoderPrecision: value("encoderPrecision"), decoderPrecision: value("decoderPrecision"), languages: ["en", "ru"] },
};
const browser = await chromium.launch({
  channel: "chrome", headless: true, ignoreDefaultArgs: ["--mute-audio"],
  args: ["--enable-unsafe-webgpu", "--autoplay-policy=no-user-gesture-required", ...(tab === undefined
    ? ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${resolve(microphone)}`]
    : ["--auto-select-tab-capture-source-by-title=CALL TAB"])],
});
let failed = false;
try {
  const page = await browser.newPage();
  page.on("console", (m) => m.type() === "error" && console.log("console:", m.text().slice(0, 300)));
  await page.goto(`${origin}${tab === undefined ? "" : "#microphone-from-page"}`);
  console.log("graphics chip:", JSON.stringify(await page.evaluate(() => window.adapter())));
  await page.evaluate((o) => window.prepare(o), options);
  await page.waitForFunction(() => ["ready", "failed"].includes(window.exact()), null, { timeout: 900_000 });
  if (tab !== undefined) {
    await (await browser.newPage()).goto(`${origin}call`);
    await page.bringToFront();
  }
  await page.evaluate((o) => window.startOnClick(o), options);
  await page.mouse.click(5, 5);
  await page.waitForTimeout(Number(seconds) * 1000);
  await page.evaluate(() => window.stop());
  const events = await page.evaluate(() => window.events);
  for (const event of events) console.log(JSON.stringify(event));
  const lines = events.filter((e) => e.line);
  const middle = (key) => lines.map((l) => l[key]).sort((a, b) => a - b)[Math.floor(lines.length / 2)];
  console.log(`${lines.length} lines; middle ${middle("sttMs")} ms of work per phrase, on the page ${middle("afterEndMs")} ms after its last word; ${events.filter((e) => e.draft).length} drafts`);
  // The first report comes before the sound does.
  const short = events.filter((e) => e.beat).slice(1).filter((e) => e.beat !== "all sound");
  // A piece that comes a moment late counts in the next report: one report of 90 % is no loss.
  const lost = short.length === 1 && short[0].beat.match(/\d+(?=%)/g).every((share) => Number(share) >= 90) ? [] : short;
  const speakers = tab === undefined ? ["user"] : ["user", "them"];
  for (const speaker of speakers) console.log(`${speaker}: ${lines.filter((l) => l.speaker === speaker).length} lines`);
  const words = (text) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  let wrong = false;
  for (const [speaker, file] of [["user", microphone], ["them", tab]].filter(([, file]) => file !== undefined && existsSync(`${file}.txt`))) {
    const spoken = words(readFileSync(`${file}.txt`, "utf8"));
    const got = lines.filter((l) => l.speaker === speaker).flatMap((l) => words(l.line));
    const share = wrongWords(spoken, got) / spoken.length;
    console.log(`${speaker}: ${got.length} words of ${spoken.length}, wrong ${(100 * share).toFixed(1)} %`);
    wrong ||= !(share <= MOST_WRONG_WORDS);
  }
  failed = wrong || !speakers.every((speaker) => lines.some((l) => l.speaker === speaker)) || lost.length > 0 || (await page.evaluate(() => window.exact())) !== "ready";
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
