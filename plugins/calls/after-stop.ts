// After Stop the agent of a call gets every word. The words stand only in transcript.md; here is the hash of those that BB
// took for the agent last. The agent is behind while the call holds others.

/** Late lines come together; the agent hears of them this long after the last one. */
const LATE_LINES_MS = 3000;

export interface AfterStopDeps {
  /** Of the words of the call now; "" when nothing was said or the call is gone. */
  speechHash: (id: string) => string;
  isListening: (id: string) => boolean;
  isArchived: (id: string) => Promise<boolean>;
  /** What saveGivenHash saved; "" from the first Start until then, undefined before it. */
  givenHash: (id: string) => string | undefined;
  saveGivenHash: (id: string, hash: string) => Promise<void>;
  /** Sends the agent the end of the call. Gives the hash of the words it was taken from. */
  sendEnd: (id: string) => Promise<string>;
  /** A failed message goes out again after `seconds`, twice that, and so on, `times` times; then at the next start of BB. */
  again: () => { seconds: number; times: number };
  warn: (what: string) => (error: unknown) => void;
}

export function openAfterStop({ speechHash, isListening, isArchived, givenHash, saveGivenHash, sendEnd, again, warn }: AfterStopDeps) {
  const tries = new Map<string, number>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const turns = new Map<string, Promise<unknown>>();

  /** One message with words of a call at a time, so nobody counts on one that still can fail. */
  function inTurn<T>(id: string, work: () => Promise<T>): Promise<T> {
    const done = (turns.get(id) ?? Promise.resolve()).then(work);
    const ended: Promise<unknown> = done.catch(() => undefined).then(() => void (turns.get(id) === ended && turns.delete(id)));
    turns.set(id, ended);
    return done;
  }
  function isBehind(id: string): boolean {
    const last = givenHash(id);
    return last !== undefined && !isListening(id) && speechHash(id) !== last;
  }
  /** BB took the words of this hash for the agent. When it is not saved, the agent gets them once more after a restart. */
  const given = (id: string, hash: string): Promise<void> => saveGivenHash(id, hash).catch(warn("the hash of the last words was not saved"));
  /** Tells the agent what it does not have. Never in an archived call: there it waits until the call comes back. */
  const tell = (id: string): Promise<void> => inTurn(id, async () => {
    if (!isBehind(id) || (await isArchived(id)) || !isBehind(id)) return;
    await given(id, await sendEnd(id));
  });
  function catchUp(id: string, wait = LATE_LINES_MS): void {
    clearTimeout(timers.get(id));
    timers.set(id, setTimeout(() => {
      timers.delete(id);
      tell(id).catch((error: unknown) => {
        warn("the agent was not told of the last words")(error);
        tryAgain(id);
      });
    }, wait));
  }
  function tryAgain(id: string): void {
    const n = tries.get(id) ?? 0;
    const { seconds, times } = again();
    if (n >= times) return;
    tries.set(id, n + 1);
    catchUp(id, seconds * 1000 * 2 ** n);
  }
  return {
    inTurn, isBehind, given, tell, catchUp, tryAgain,
    /** BB lost the turn that had the words. */
    async lost(id: string): Promise<void> {
      if (givenHash(id) === undefined || isListening(id)) return;
      await given(id, "");
      tryAgain(id);
    },
    /** The result knows all words, or the user listens on: the next failure has all its tries. */
    settled: (id: string): void => void tries.delete(id),
    dispose: (): void => timers.forEach((timer) => clearTimeout(timer)),
  };
}
