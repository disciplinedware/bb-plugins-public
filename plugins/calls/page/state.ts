// What the page knows of the calls: the server's answers, kept outside the components, so a screen that opens anew shows its
// parts in their places at once.
import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRealtimeConnectionState, type useRpc } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { CallRow, CallView, Feed, listeningSchema, rpcContract } from "../contract";
import type { Entry } from "../core/files";
import { askFrom, CHANGED, joined, TALKED } from "../core/shown";

export type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
/** Browsers name a lost connection each in their own words: "Failed to fetch", "Load failed", "NetworkError when …". */
const LOST = /^(TypeError: )?(failed to fetch|load failed|networkerror)/iu;
export const errorText = (cause: unknown): string => {
  const text = cause instanceof Error ? cause.message : String(cause);
  return LOST.test(text) ? "BB did not answer. Check the connection." : text;
};

/** While a call is listened to, its state is read again this often: a phone that slept can miss the signal of its end. */
const LIVE_READ_SECONDS = 10;
/** A read that failed is repeated after this time, each next one after twice the time, up to the last number. */
const FAILED_READ_SECONDS = 2;
const FAILED_READ_MAX_SECONDS = 30;
const readers = new Set<() => void>();
/** So many answers stay in the memory of the window: those read last. */
const ANSWERS_KEPT = 20;
/** Every part of the page reads its answer again. */
export function readAgain(): void {
  for (const read of readers) read();
}

/**
 * The answers by key, shared by all parts that show them. The order is shared too: answers can come out of order, and an
 * older one never replaces a newer one, whichever part asked.
 */
class Answers<T> {
  readonly values = new Map<string, T>();
  readonly shownBy = new Set<() => void>();
  private asked = 0;
  private readonly newest = new Map<string, number>();
  ask(): number {
    return (this.asked += 1);
  }
  take(key: string, number: number, value: T): void {
    if (number < (this.newest.get(key) ?? 0)) return;
    this.newest.set(key, number);
    this.values.delete(key);
    this.values.set(key, value);
    if (this.values.size > ANSWERS_KEPT) {
      const [oldest] = this.values.keys();
      this.values.delete(oldest);
      this.newest.delete(oldest);
    }
    for (const show of this.shownBy) show();
  }
}

/** Asks the server at once and at each `signal`. The last answer for `key` stays while a new one is on its way. */
function useAnswer<T>(kept: Answers<T>, key: string | null, signal: string, ask: (before: T | undefined) => Promise<T>) {
  const [, setCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [failures, setFailures] = useState(0);
  const lastGood = useRef(0);
  const read = useCallback(() => {
    if (key === null) return;
    const number = kept.ask();
    ask(kept.values.get(key)).then((answer) => {
      lastGood.current = Math.max(lastGood.current, number);
      setError(null);
      setFailures(0);
      kept.take(key, number, answer);
    }, (cause: unknown) => {
      if (number <= lastGood.current) return;
      setError(errorText(cause));
      setFailures((n) => n + 1);
    });
    // `ask` is a new function at each render; it depends on `key` alone.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kept, key]);
  // Signals sent while the connection was away are lost, so its return asks again.
  const connected = useRealtimeConnectionState() === "connected";
  useEffect(() => {
    const show = () => setCount((n) => n + 1);
    kept.shownBy.add(show);
    return () => void kept.shownBy.delete(show);
  }, [kept]);
  useEffect(read, [read, connected]);
  useRealtime(signal, read);
  useEffect(() => {
    if (failures === 0) return;
    const timer = setTimeout(read, Math.min(FAILED_READ_SECONDS * 2 ** (failures - 1), FAILED_READ_MAX_SECONDS) * 1000);
    return () => clearTimeout(timer);
  }, [failures, read]);
  useEffect(() => {
    const seen = () => {
      if (document.visibilityState === "visible") read();
    };
    readers.add(read);
    document.addEventListener("visibilitychange", seen);
    return () => {
      readers.delete(read);
      document.removeEventListener("visibilitychange", seen);
    };
  }, [read]);
  return { value: key === null ? undefined : kept.values.get(key), error, read };
}

export interface CallList {
  calls: CallRow[];
  listening: z.infer<typeof listeningSchema> | null;
}
const lists = new Answers<CallList>();
const views = new Answers<CallView>();
const feeds = new Answers<Feed>();

export function useCallList(rpc: Rpc) {
  const answer = useAnswer(lists, "all", CHANGED, () => rpc.call("calls_list"));
  const live = answer.value?.listening != null;
  const { read } = answer;
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(read, LIVE_READ_SECONDS * 1000);
    return () => clearInterval(timer);
  }, [live, read]);
  return answer;
}

export const useCallView = (rpc: Rpc, callId: string | null) =>
  useAnswer(views, callId, CHANGED, async (before) => {
    const have: readonly Entry[] = before?.entries ?? [];
    const from = askFrom(have);
    const { call } = await rpc.call("call_get", { callId: callId ?? "", from, edition: before?.edition ?? 0 });
    return { ...call, entries: joined(have, call.from, call.entries) };
  });

export const useFeed = (rpc: Rpc, callId: string | null) => useAnswer(feeds, callId, TALKED, () => rpc.call("feed_get", { callId: callId ?? "" }));

/** The seconds now, each second while `active`. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now() / 1000);
    const timer = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

export const newestHint = (call: CallView | undefined): number => Math.max(0, ...(call?.hintList ?? []).map((h) => h.number));

export const pad = (n: number) => String(n).padStart(2, "0");
/** "12:04", or "1:12:04" after an hour. */
export function elapsed(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${s >= 3600 ? `${Math.floor(s / 3600)}:` : ""}${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
}
export const clock = (at: number) => new Date(at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export const day = (at: number) => new Date(at * 1000).toLocaleDateString("en", { month: "short", day: "numeric" });
export const count = (n: number, thing: string) => `${n} ${thing}${n === 1 ? "" : "s"}`;
/** The planned time `2026-12-26 11:00` as "Dec 26, 11:00"; other words stay as they are. */
export function planned(when: string): string {
  const at = new Date(when.replace(" ", "T"));
  return Number.isNaN(at.getTime()) ? when : `${day(at.getTime() / 1000)}, ${clock(at.getTime() / 1000)}`;
}
