// Turns phrases into text in the browser, in a worker of its own so the page stays responsive. Sound never leaves it.
// Built by scripts/build-speech.mjs into speech/worker.js, which the plugin's server part serves.
import { Tensor, env, pipeline, type AutomaticSpeechRecognitionPipeline } from "@huggingface/transformers";
import * as ort from "onnxruntime-web/webgpu";
import { all } from "../core/words";
import { Parakeet } from "./parakeet";
import type { FromSpeech, ModelName, SpeechOptions, ToSpeech } from "./speech-messages";

const scope = self as unknown as { postMessage: (message: FromSpeech) => void; onmessage: ((event: MessageEvent<ToSpeech>) => void) | null };
const RATE = 16000;
const DOWNLOAD_ATTEMPTS = 8;
const PART_BYTES = 16 * 1024 * 1024;
const PARTS_AT_ONCE = 6;
/** What Whisper writes on noise or silence; such a phrase is no speech. */
const NOT_SPEECH = new Set(["", ".", ...all("notSpeech")]);

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

let recognizer: AutomaticSpeechRecognitionPipeline | null = null;
let exact: Parakeet | null = null;
let languages: string[] = [];

async function hasChip(): Promise<boolean> {
  const adapter = await (navigator as unknown as { gpu?: { requestAdapter: () => Promise<{ features: Set<string> } | null> } }).gpu?.requestAdapter();
  return adapter?.features.has("shader-f16") ?? false;
}

const files = new Map<string, { loaded: number; total: number }>();
let reportedAt = 0;
function progress(file: string, loaded: number, total: number): void {
  files.set(file, { loaded, total });
  if (Date.now() - reportedAt < 1000) return;
  reportedAt = Date.now();
  const all = [...files.values()];
  scope.postMessage({ type: "progress", loadedBytes: all.reduce((n, f) => n + f.loaded, 0), totalBytes: all.reduce((n, f) => n + f.total, 0) });
}

/** Tries again after a network break, which a download of this size meets. */
async function withRetries<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (attempt === DOWNLOAD_ATTEMPTS || !/fetch|network/i.test(reason(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }
  }
}

const address = (options: SpeechOptions, name: string) => `https://huggingface.co/${options.model}/resolve/${options.revision}/${name}`;

/** From the browser's own store, else from the network, and then kept. Without room in the store the model still works. */
async function kept(key: string, download: () => Promise<Uint8Array<ArrayBuffer>>): Promise<Uint8Array<ArrayBuffer>> {
  const store = await caches.open("calls-speech");
  const found = await store.match(key);
  if (found !== undefined) return new Uint8Array(await found.arrayBuffer());
  const bytes = await withRetries(download);
  await store.put(key, new Response(bytes)).catch(() => undefined);
  return bytes;
}

/** A download that gives nothing for so long is broken, also when the browser does not notice. */
const SILENT_SECONDS = 60;
async function get(url: string, range: string | null): Promise<{ headers: Headers; bytes: Uint8Array<ArrayBuffer> }> {
  const broken = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = () => {
    clearTimeout(timer);
    timer = setTimeout(() => broken.abort(new Error("network break: nothing came for a minute")), SILENT_SECONDS * 1000);
  };
  try {
    wait();
    const answer = await fetch(url, { signal: broken.signal, ...(range === null ? {} : { headers: { range: `bytes=${range}` } }) });
    if (!answer.ok || answer.body === null) throw new Error(`the model file ${url} is not available: ${answer.status}`);
    const pieces: Uint8Array[] = [];
    const reader = answer.body.getReader();
    for (;;) {
      wait();
      const { value, done } = await reader.read();
      if (done) break;
      pieces.push(value);
    }
    const bytes = new Uint8Array(pieces.reduce((n, piece) => n + piece.length, 0));
    let at = 0;
    for (const piece of pieces) {
      bytes.set(piece, at);
      at += piece.length;
    }
    return { headers: answer.headers, bytes };
  } finally {
    clearTimeout(timer);
  }
}

/** Sizes of the model's large files, asked first, so the progress tells the true whole from its first message. */
async function sizes(options: SpeechOptions, names: string[]): Promise<number[]> {
  return Promise.all(names.map(async (name) => {
    const url = address(options, name);
    const text = await kept(`${url}?size`, async () => {
      const size = (await get(url, "0-0")).headers.get("content-range")?.split("/")[1];
      if (!(Number(size) > 0)) throw new Error(`the size of the model file ${name} is not known`);
      return new TextEncoder().encode(size);
    });
    const size = Number(new TextDecoder().decode(text));
    progress(name, 0, size);
    return size;
  }));
}

/** A large model file in parts; each part is kept as it comes, so a closed page or a network break loses at most the parts on their way. */
async function largeFile(options: SpeechOptions, name: string, size: number): Promise<Uint8Array> {
  const url = address(options, name);
  const whole = new Uint8Array(size);
  let loaded = 0;
  let next = 0;
  const downloadParts = async () => {
    while (next < size) {
      const from = next;
      const to = Math.min(size, (next += PART_BYTES));
      const part = await kept(`${url}?from=${from}&to=${to}`, async () => {
        const { bytes } = await get(url, `${from}-${to - 1}`);
        if (bytes.length !== to - from) throw new Error("network break: a part of the file is not complete");
        return bytes;
      });
      whole.set(part, from);
      progress(name, (loaded += part.length), size);
    }
  };
  await Promise.all(Array.from({ length: PARTS_AT_ONCE }, downloadParts));
  return whole;
}

function useRuntime(wasm: { wasmPaths?: unknown }, runtimeUrl: string): void {
  const file = (end: string) => `${runtimeUrl}ort-wasm-simd-threaded.asyncify.${end}?v=${ort.env.versions.web}`;
  wasm.wasmPaths = { mjs: file("mjs"), wasm: file("wasm") };
}

async function loadExact(options: SpeechOptions): Promise<void> {
  if (!(await hasChip())) throw new Error("this browser gives no access to the graphics chip");
  useRuntime(ort.env.wasm, options.runtimeUrl);
  const names = [`encoder-model.${options.encoderPrecision}.onnx`, `decoder_joint-model.${options.decoderPrecision}.onnx`, "nemo128.onnx"];
  const size = await sizes(options, names);
  const session = async (at: number, device: "webgpu" | "wasm") => ort.InferenceSession.create(await largeFile(options, names[at], size[at]), { executionProviders: [device], logSeverityLevel: 3 });
  const vocabulary = await kept(address(options, "vocab.txt"), async () => (await get(address(options, "vocab.txt"), null)).bytes);
  const encoder = await session(0, "webgpu");
  const decoder = await session(1, "wasm");
  exact = new Parakeet(ort, { encoder, decoder, features: await session(2, "wasm") }, Parakeet.vocabulary(new TextDecoder().decode(vocabulary)));
}

async function loadQuick(options: SpeechOptions): Promise<void> {
  languages = options.languages;
  env.allowLocalModels = false;
  if (env.backends.onnx.wasm === undefined) throw new Error("this browser cannot run the speech model (no WebAssembly)");
  useRuntime(env.backends.onnx.wasm, options.runtimeUrl);
  // The library tells nothing of its own runtime, about 27 MB: on a slow line it would look like a model that hangs.
  env.fetch = async (input: string | URL, init?: RequestInit) => {
    const answer = await fetch(input, init);
    if (answer.body === null || !String(input).startsWith(options.runtimeUrl)) return answer;
    const total = Number(answer.headers.get("content-length"));
    let loaded = 0;
    const counted = new TransformStream<Uint8Array, Uint8Array>({
      transform(piece, out) {
        loaded += piece.length;
        progress(String(input), loaded, Math.max(loaded, total));
        out.enqueue(piece);
      },
    });
    return new Response(answer.body.pipeThrough(counted), answer);
  };
  recognizer = await withRetries(() => pipeline("automatic-speech-recognition", options.processorModel, {
    revision: options.processorRevision, device: "wasm", dtype: "q8",
    progress_callback: (info) => {
      if (info.status === "progress") progress(info.file, info.loaded, info.total);
    },
  }));
}

async function load(options: SpeechOptions, model: ModelName): Promise<void> {
  await (model === "exact" ? loadExact(options) : loadQuick(options));
  scope.postMessage({ type: "preparing" });
  const started = performance.now();
  // The first run compiles the model for the graphics chip; done on silence, so the first real phrase does not wait.
  const silence = new Float32Array(2 * RATE);
  if (exact !== null) await exact.recognize(silence);
  else if (recognizer !== null) {
    // The model may not know a language of the browser.
    const known = codes(recognizer);
    languages = languages.filter((language) => `<|${language}|>` in known);
    if (languages.length === 0) languages = ["en"];
    await recognizer(silence, { language: languages[0], task: "transcribe", max_new_tokens: 1 });
  }
  scope.postMessage({ type: "ready", prepareMs: Math.round(performance.now() - started) });
}

const codes = (asr: AutomaticSpeechRecognitionPipeline) => (asr.model.generation_config as unknown as { lang_to_id: Record<string, number> }).lang_to_id;

/** The library takes English when no language is given, so the model itself is asked which of our languages it hears. */
async function detectLanguage(asr: AutomaticSpeechRecognitionPipeline, samples: Float32Array): Promise<string> {
  if (languages.length === 1) return languages[0];
  const config = asr.model.generation_config as unknown as { decoder_start_token_id: number };
  const known = codes(asr);
  const { input_features } = await asr.processor(samples);
  const { logits } = await asr.model({ input_features, decoder_input_ids: new Tensor("int64", [BigInt(config.decoder_start_token_id)], [1, 1]) });
  const scores = logits.to("float32").data as Float32Array;
  const score = (language: string) => scores[known[`<|${language}|>`]!] ?? -Infinity;
  return languages.reduce((best, language) => (score(language) > score(best) ? language : best));
}

async function whisper(asr: AutomaticSpeechRecognitionPipeline, samples: Float32Array): Promise<string> {
  const result = await asr(samples, { language: await detectLanguage(asr, samples), task: "transcribe" });
  const text = (Array.isArray(result) ? result[0] : result).text.trim();
  return NOT_SPEECH.has(text.toLowerCase()) ? "" : text;
}

async function recognize(id: number, samples: Float32Array): Promise<void> {
  const started = performance.now();
  const text = exact !== null ? await exact.recognize(samples) : recognizer !== null ? await whisper(recognizer, samples) : null;
  if (text === null) throw new Error("the speech model is not loaded");
  scope.postMessage({ type: "text", id, text, ms: Math.round(performance.now() - started) });
}

// One job at a time, in order: phrases that arrive while the model loads wait here.
let jobs: Promise<void> = Promise.resolve();
scope.onmessage = ({ data }) => {
  jobs = jobs.then(() =>
    data.type === "load"
      ? load(data.options, data.model).catch((error: unknown) => scope.postMessage({ type: "load-failed", message: reason(error) }))
      : recognize(data.id, data.samples).catch((error: unknown) => scope.postMessage({ type: "phrase-failed", id: data.id, message: reason(error) })),
  );
};
