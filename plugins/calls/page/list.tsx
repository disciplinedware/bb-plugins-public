// All calls: the page while no call is open.
import type { ReactNode } from "react";
import { nameOf } from "../core/files";
import type { CallRow } from "../contract";
import { clock, count, day, planned, type CallList } from "./state";

const daysAgo = (at: number): number => Math.round((new Date().setHours(0, 0, 0, 0) - new Date(at * 1000).setHours(0, 0, 0, 0)) / 86400000);
/** A planned day that is over: the user held the call without Start, or it did not happen. The day itself stays, because calls begin late. */
const isPast = (when: string | null): boolean => when !== null && daysAgo(new Date(`${when.slice(0, 10)}T00:00:00`).getTime() / 1000) > 0;
function groupOf(call: CallRow): string {
  if (call.heardAt === null) return call.archived ? "Archived" : isPast(call.when) ? "Not recorded" : "Planned";
  const days = daysAgo(call.heardAt);
  return days <= 0 ? "Today" : days === 1 ? "Yesterday" : days <= 7 ? "Past 7 days" : "Earlier";
}
const GROUPS = ["Planned", "Today", "Yesterday", "Past 7 days", "Earlier", "Not recorded", "Archived"];

function about(call: CallRow, listening: boolean): string {
  if (listening) return "Listening";
  if (call.heardAt === null) return [call.when === null ? "" : planned(call.when), call.materials > 0 ? count(call.materials, "material") : ""].filter((part) => part !== "").join(" · ") || "No time set";
  const when = daysAgo(call.heardAt) <= 1 ? clock(call.heardAt) : `${day(call.heardAt)}, ${clock(call.heardAt)}`;
  return call.archived ? `${when} · archived` : `${when} · ${Math.max(1, Math.round(call.heardSeconds / 60))} min · ${count(call.hints, "hint")}`;
}

export function CallNav({ notice, list, locked, onSelect, onNew }: {
  notice: ReactNode; list: CallList | undefined; locked: boolean; onSelect: (callId: string) => void; onNew: () => void;
}) {
  const calls = [...(list?.calls ?? [])].sort((a, b) =>
    a.heardAt === null && b.heardAt === null ? (a.when ?? "9").localeCompare(b.when ?? "9") || a.callId.localeCompare(b.callId) : (b.heardAt ?? 0) - (a.heardAt ?? 0));
  return (
    <nav aria-label="Calls" className="ca-nav">
      <div className="ca-nav-new">
        <button type="button" className="rp-btn" disabled={locked} onClick={onNew}>New call</button>
      </div>
      {notice}
      <div className="ca-nav-list">
        {GROUPS.map((group) => {
          const rows = calls.filter((call) => groupOf(call) === group);
          return rows.length === 0 ? null : (
            <section key={group} aria-label={group}>
              <h2>{group}</h2>
              {rows.map((call) => {
                const listening = list?.listening?.callId === call.callId;
                return (
                  <button key={call.callId} type="button" className="ca-nav-row" title={call.title} onClick={() => onSelect(call.callId)}>
                    <span className="ca-nav-text">
                      <b>{nameOf(call.title)}</b>
                      <small>{about(call, listening)}</small>
                    </span>
                    {listening && <span className="ca-nav-on" role="img" aria-label="Listening now" />}
                  </button>
                );
              })}
            </section>
          );
        })}
        {list?.calls.length === 0 && <p className="rp-muted">No calls yet.</p>}
      </div>
    </nav>
  );
}
