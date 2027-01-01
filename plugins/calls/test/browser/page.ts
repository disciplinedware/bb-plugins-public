// The real listener and speech worker on a bare page, with a server that only writes down what it gets.
import { listenerState, prepareModel, startListening, stopListening, watchListener, type ListenerOptions } from "../../listener/listener";

if (location.hash === "#microphone-from-page") {
  navigator.mediaDevices.getUserMedia = async () => {
    const audio = new Audio("/microphone.wav") as HTMLAudioElement & { captureStream: () => MediaStream };
    await audio.play();
    return audio.captureStream();
  };
}
const from = performance.now();
const events: unknown[] = [];
const note = (event: object) => void events.push({ at: Math.round(performance.now() - from), ...event });
let models = "";
let drafts = "";
watchListener(() => {
  const s = listenerState();
  const now = (["quick", "exact"] as const).map((name) => {
    const m = s.models[name];
    return `${name} ${m.state}${m.state === "loading" ? ` ${Math.floor(m.loadedBytes / 2e8) * 200}/${Math.round(m.totalBytes / 1e6)} MB` : ""}${m.prepareMs === null ? "" : ` in ${m.prepareMs} ms`}${m.message ?? ""}`;
  }).join(", ");
  if (now !== models) note({ models: (models = now) });
  if (s.drafts.user !== drafts) note({ draft: (drafts = s.drafts.user) });
  if (s.error !== null) note({ error: s.error });
});
const server = {
  start: async () => ({ stretchId: "test", callId: "test" }),
  line: async (_: string, line: { speaker: string; text: string; end: number; start: number; sttMs: number }) =>
    {
    note({ speaker: line.speaker, line: line.text, seconds: +(line.end - line.start).toFixed(1), sttMs: line.sttMs, afterEndMs: Math.round(Date.now() - line.end * 1000) });
    return { kept: true };
  },
  beat: async (_: string, { model }: { model: string }) => {
    note({ beat: model.split(", ").at(-1) });
    return { go: true };
  },
  end: async (_: string, reason: string) => note({ ended: reason }),
  leave: () => undefined,
};
Object.assign(window, {
  events,
  prepare: (options: ListenerOptions) => prepareModel(options),
  /** A browser shares a tab only after a click. */
  startOnClick: (options: ListenerOptions) => {
    document.onclick = () => void startListening(server, options);
  },
  stop: async () => { const t = performance.now(); await stopListening(); note({ stopMs: Math.round(performance.now() - t) }); },
  exact: () => listenerState().models.exact.state,
  adapter: async () => {
    const a = await (navigator as any).gpu?.requestAdapter();
    return a ? { vendor: a.info.vendor, architecture: a.info.architecture, f16: a.features.has("shader-f16"), largestBuffer: a.limits.maxStorageBufferBindingSize } : null;
  },
});
