// What this window knows of the recording: from Calls for Mac (program.ts) where it runs, else from the window's own listener
// (listener.ts), which gets BB's RPC as its server.
import { useSyncExternalStore } from "react";
import type { useRpc } from "@get-bb/plugin-sdk/app";
import type { SettingsView, rpcContract } from "../contract";
import { IDLE, listenerState, Refused, startListening, stopListening, watchListener, type ListenerState, type ModelOptions } from "./listener";
import { programNow, startProgram, stopProgram, watchProgram, type Program } from "./program";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
const PLUGIN = "/api/v1/plugins/calls";
const FILES = `${PLUGIN}/http/speech/`;

const watchBoth = (watcher: () => void) => {
  const stops = [watchListener(watcher), watchProgram(watcher)];
  return () => stops.forEach((stop) => stop());
};
/** The program's state in the words of the page; React wants the same object until something changes. */
let shown: { of: Program; as: ListenerState } | null = null;
function programState(program: Program): ListenerState {
  if (shown?.of !== program) shown = { of: program, as: fromProgram(program) };
  return shown.as;
}
export function fromProgram(program: Program): ListenerState {
  const { is, state, starting } = program;
  if (state === null && program.broke !== null && starting === null) {
    const { stretchId, lines, unsaved } = program.broke;
    return { ...IDLE, stretchId, lines, error: `Calls for Mac ended, and the recording with it.${unsaved > 0 ? ` Phrases lost: ${unsaved}.` : ""} Open it from Applications and press Continue call.` };
  }
  if (state === null || (starting !== null && state.phase === "idle")) return starting === null ? IDLE : { ...IDLE, phase: "starting", asks: is === "asks" ? "program" : "server" };
  const { model: m } = state;
  const listening = state.phase === "listening";
  return {
    ...IDLE,
    stretchId: state.stretchId || null, phase: state.phase, asks: state.phase === "starting" ? "server" : null, startedAt: state.startedAt || null,
    callSound: state.callSound,
    callSoundProblem: state.callSoundProblem || (listening && state.callSound && !state.callSoundHeard ? NOT_HEARD : null),
    models: { ...IDLE.models, exact: { ...IDLE.models.exact, state: m.state, loadedBytes: m.loadedBytes, totalBytes: m.totalBytes, message: m.message || null } },
    soundLost: state.soundLost, peopleLost: state.peopleLost, drafts: { user: state.speaking.user ? "…" : "", them: state.speaking.them ? "…" : "" }, lines: state.lines,
    waiting: state.waiting, unsaved: state.unsaved, unsavedWhy: state.unsavedWhy, error: state.error || null, undelivered: state.undelivered || null,
  };
}
/** macOS gives silence, not an error, when the user did not allow the sound. */
export const NOT_HEARD = "The others are not heard yet. If they speak, allow Calls in System Settings, Privacy & Security, Screen & System Audio Recording. Then press Stop and Continue call.";

const ownIsBusy = () => listenerState().phase !== "idle" || listenerState().unsaved > 0;
const current = (): ListenerState => {
  const program = programNow();
  return ownIsBusy() || (program.is === "absent" && program.starting === null && program.broke === null) ? listenerState() : programState(program);
};
export const useListener = (): ListenerState => useSyncExternalStore(watchBoth, current, current);
export const useProgram = (): Program => useSyncExternalStore(watchProgram, programNow, programNow);

let recorded: { slot: number; callId: string | null } | null = null;
/** This screen shows the call this window listens to, or listened to last. A new call has no id until the sound is there, so its screen counts. */
export const isRecorded = (slot: number, callId: string | null): boolean => {
  const program = programNow();
  const state = program.state ?? program.broke;
  // The program goes on when this page is loaded again, and only it knows the call then.
  if (state !== null && state.callId !== "" && !ownIsBusy() && program.starting === null) return state.callId === callId;
  return isStartedHere(slot, callId);
};
const isStartedHere = (slot: number, callId: string | null): boolean => recorded !== null && (recorded.callId === null ? recorded.slot === slot : recorded.callId === callId);

/** BB's word on a request that reached the plugin: it says no. All others mean that no answer came. */
const NO = new Set(["handler_error", "invalid_input", "not_found", "forbidden"]);
const said = <T,>(request: Promise<T>): Promise<T> =>
  request.catch((error: unknown) => {
    throw error instanceof Error && NO.has(String((error as { code?: unknown }).code)) ? new Refused(error.message) : error;
  });
/** "de-AT" and "de" are one language to the speech model. */
const browserLanguages = (): string[] => [...new Set(navigator.languages.map((language) => language.split("-")[0]!.toLowerCase()))];

const url = (file: string) => new URL(FILES + file, window.location.origin).href;
const modelOptions = ({ sttModel, listener: l }: SettingsView): ModelOptions => ({
  workerUrl: url("worker.js"),
  prepareSeconds: l.prepareSeconds, freeModelMinutes: l.freeModelMinutes,
  speech: {
    runtimeUrl: url(""), model: sttModel, revision: l.sttRevision, processorModel: l.processorModel, processorRevision: l.processorRevision,
    encoderPrecision: l.encoderPrecision, decoderPrecision: l.decoderPrecision, languages: l.languages.length > 0 ? l.languages : browserLanguages(),
  },
});

/** Stops what records on this computer. */
export const stopRecording = (): Promise<unknown> => Promise.all([stopListening(), stopProgram()]);

/** Call it straight from the click: the browser shares sound only then. `ensure` makes the folder of a new call, once the sound is there. */
export function startCall(rpc: Rpc, settings: SettingsView, screen: { slot: number; callId: string | null }, ensure: () => Promise<string>, withCallSound: boolean): Promise<void> {
  const l = settings.listener;
  recorded = { ...screen };
  if (programNow().is !== "absent") {
    return startProgram(async () => {
      const callId = await ensure();
      recorded = { slot: screen.slot, callId };
      return callId;
    });
  }
  return startListening(
    {
      start: async () => {
        const callId = await ensure();
        recorded = { slot: screen.slot, callId };
        return { ...(await rpc.call("call_start", { callId })), callId };
      },
      line: (stretchId, line) => said(rpc.call("line_add", { stretchId, ...line })),
      beat: (stretchId, state) => rpc.call("listen_beat", { stretchId, ...state }),
      end: async (stretchId, reason) => void (await said(rpc.call("listen_end", { stretchId, reason: reason.slice(0, 300) }))),
      leave: (stretchId, reason) => void navigator.sendBeacon(`${PLUGIN}/rpc/listen_end`, new Blob([JSON.stringify({ stretchId, reason })], { type: "application/json" })),
    },
    {
      ...modelOptions(settings),
      minLoudness: l.minLoudness, pauseMs: l.pauseMs, maxPhraseSeconds: l.maxPhraseSeconds, minPhraseSeconds: l.minPhraseSeconds,
      withCallSound, maxMinutes: settings.maxCallMinutes, stopSeconds: l.stopSeconds, beatSeconds: l.beatSeconds, answerSeconds: l.answerSeconds, lostSeconds: l.lostSeconds,
    },
  );
}
