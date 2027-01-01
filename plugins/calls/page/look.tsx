// The two parts every block of the page is made of.
import type { ReactNode } from "react";
import "./look.css";

export function Pill(props: { tone: "ok" | "bad" | "mute" | "info"; children: ReactNode; dot?: boolean }) {
  return (
    <span className={`rp-pill rp-${props.tone}`}>
      {props.dot && <span className="rp-dot" aria-hidden="true" />}
      {props.children}
    </span>
  );
}

export function Panel(props: { title: ReactNode; action?: ReactNode; list?: boolean; children: ReactNode }) {
  return (
    <section className="rp-panel">
      <div className="rp-head">
        <h2 style={{ margin: 0, fontSize: "1rem", fontWeight: 600 }}>{props.title}</h2>
        {props.action}
      </div>
      <div className={"rp-body" + (props.list ? " rp-list" : "")}>{props.children}</div>
    </section>
  );
}
