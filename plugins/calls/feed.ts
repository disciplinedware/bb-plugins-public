// The talk with the agents of a call, as the page shows it: what the user typed, on the page or in the BB chat, and the answers to that.
// The plugin's own messages and the agent's turns on them stay out.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { readParts, SILENT } from "./core/rules";

export interface FeedMessage {
  id: string;
  at: number; // Unix milliseconds
  who: "user" | "agent";
  text: string;
}

const TYPES = ["client/turn/requested", "turn/input/accepted", "item/completed", "turn/completed", "system/error", "provider/error"] as const;
const PAGE = 100;
const MAX_PROBLEM = 300;
/** So many chats stay read in the memory; another one is read again from its start. */
const THREADS_KEPT = 20;

interface Thread {
  seq: number;
  messages: FeedMessage[];
  /** Requests of the user that no turn took yet. */
  typed: Set<string>;
  /** Turns that hold a message the user typed. */
  answering: Set<string>;
  /** What BB said about the last failure of this chat. */
  problem: string;
  reading: Promise<void>;
}

const isSilent = (text: string) => text.toLowerCase().replace(/[^\p{L}]/gu, "") === SILENT;

/** `pluginId`: BB names the plugin that sent a message; no text in it can change that. */
export function openFeed(bb: BbPluginApi, pluginId: string) {
  const threads = new Map<string, Thread>();

  async function readOn(threadId: string, thread: Thread): Promise<void> {
    for (;;) {
      const events = await bb.sdk.threads.events.list({ threadId, afterSeq: String(thread.seq), limit: String(PAGE), types: TYPES });
      for (const event of events) {
        thread.seq = event.seq;
        const turnId = event.scope.kind === "turn" ? event.scope.turnId : null;
        if (event.type === "client/turn/requested") {
          const { requestId, senderThreadId, input, originPluginId, initiator, retryOfRequestId } = event.data;
          // Another agent, another plugin.
          if (senderThreadId !== null || (originPluginId !== undefined && originPluginId !== pluginId)) continue;
          const parts = input.flatMap((part) => (part.type === "text" ? [part.text] : []));
          // BB sends a message again by itself after a failure. Its own remarks have no request before them.
          const again = retryOfRequestId !== undefined;
          if (initiator !== "user" && !again) continue;
          const { typed: text, passedOn } = originPluginId === undefined && !again ? { typed: parts.join("\n").trim(), passedOn: false } : readParts(parts);
          if (text === "") continue;
          thread.typed.add(requestId);
          // Words passed on stand in the talk already, and so do those of a repeated message; only the answer to them is news.
          if (!passedOn && !again) thread.messages.push({ id: event.id, at: event.createdAt, who: "user", text });
        } else if (event.type === "turn/input/accepted") {
          if (turnId !== null && event.data.clientRequestId !== undefined && thread.typed.delete(event.data.clientRequestId)) thread.answering.add(turnId);
        } else if (event.type === "item/completed" && event.data.item.type === "agentMessage" && turnId !== null && thread.answering.has(turnId)) {
          const { text } = event.data.item;
          if (text.trim() !== "" && !isSilent(text)) thread.messages.push({ id: event.id, at: event.createdAt, who: "agent", text: text.trim() });
        } else if (event.type === "turn/completed" && turnId !== null) {
          thread.answering.delete(turnId);
        } else if (event.type === "system/error" || event.type === "provider/error") {
          thread.problem = (event.data.detail ?? event.data.message).trim().slice(0, MAX_PROBLEM);
        }
      }
      if (events.length < PAGE) return;
    }
  }

  return {
    /** Every message so far; only new events are read. `waits`: the user's last message has no complete answer yet. */
    async read(threadId: string): Promise<{ messages: FeedMessage[]; waits: boolean; problem: string }> {
      const thread = threads.get(threadId) ?? { seq: 0, messages: [], typed: new Set<string>(), answering: new Set<string>(), problem: "", reading: Promise.resolve() };
      threads.delete(threadId);
      threads.set(threadId, thread);
      if (threads.size > THREADS_KEPT) threads.delete([...threads.keys()][0]);
      thread.reading = thread.reading.catch(() => undefined).then(() => readOn(threadId, thread));
      await thread.reading;
      return { messages: thread.messages, waits: thread.typed.size + thread.answering.size > 0, problem: thread.problem };
    },
    forget: (threadId: string): void => void threads.delete(threadId),
  };
}
