// Research analyst desk (/analyst). Lazy chunk; reuses the operator console's components and styles.
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { LogOut } from "lucide-react";
import "../admin/admin.css";
import "./analyst.css";
import { LogoMark } from "../components/Logo";
import { api, ApiError, onAuthLost } from "../admin/api";
import { ago, dateTime, signed } from "../admin/format";
import { useApi, useInterval, useMutation, useNow } from "../admin/hooks";
import { Async, ConfirmDialog, Empty, ErrorNote, Loading, PageHead, Pill, Section, Tabs, type Tone } from "../admin/ui";
import { Composer } from "./Composer";
import type { AnalystMe, Call, DeskItem, Draft } from "./form";

export default function AnalystApp() {
  const [me, setMe] = useState<AnalystMe | null>(null);
  const [state, setState] = useState<"loading" | "out" | "in" | "error">("loading");
  const [err, setErr] = useState<unknown>(null);

  const load = useCallback(async () => {
    try {
      setMe(await api<AnalystMe>("/api/analyst/me"));
      setState("in");
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setState("out");
      else {
        setErr(e);
        setState("error");
      }
    }
  }, []);
  useEffect(() => void load(), [load]);
  useEffect(() => onAuthLost(() => setState("out")), []);

  return (
    <div className="adm-root">
      {state === "loading" && (
        <div className="adm-boot">
          <Loading label="Opening the desk" />
        </div>
      )}
      {state === "error" && (
        <div className="adm-boot">
          <ErrorNote error={err} onRetry={load} />
        </div>
      )}
      {state === "out" && <Login onDone={load} />}
      {state === "in" && me && <Desk me={me} onSignOut={() => setState("out")} />}
    </div>
  );
}

function Login({ onDone }: { onDone: () => void }) {
  const [key, setKey] = useState("");
  const m = useMutation(async () => api("/api/analyst/login", { method: "POST", body: { key: key.trim() } }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (await m.run()) onDone();
  };
  return (
    <div className="adm-login">
      <div className="adm-login__card">
        <div className="adm-login__brand">
          <LogoMark size={30} />
          <span className="eyebrow">Tudumm · research desk</span>
        </div>
        <h1 className="adm-login__t serif">Sign in to publish calls</h1>
        <p className="t2 adm-login__lede">Use the access key the owner gave you. Keep it in a password manager; it can't be shown again.</p>
        <form className="adm-login__form" onSubmit={submit}>
          <label className="field" htmlFor="an-key">
            <span>Access key</span>
            <input id="an-key" className="input mono" type="password" autoComplete="current-password" value={key} onChange={(e) => setKey(e.target.value)} maxLength={100} autoFocus required />
          </label>
          {m.error ? <ErrorNote error={m.error} compact /> : null}
          <button type="submit" className="btn btn--primary btn--lg" disabled={!key.trim() || m.pending}>
            {m.pending ? "Signing in…" : "Sign in"}
          </button>
        </form>
      </div>
    </div>
  );
}

function Desk({ me, onSignOut }: { me: AnalystMe; onSignOut: () => void }) {
  const [tab, setTab] = useState<"new" | "calls">("new");
  const [symbol, setSymbol] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [done, setDone] = useState<{ id: string; symbol: string; status: string; held: boolean } | null>(null);
  const desk = useApi<{ items: DeskItem[] }>("/api/analyst/desk");
  const mine = useApi<{ calls: Call[]; drafts: Draft[] }>("/api/analyst/calls");
  useInterval(() => {
    if (document.visibilityState === "visible") {
      desk.reload();
      if (tab === "calls") mine.reload();
    }
  }, 60_000);

  const refresh = () => {
    desk.reload();
    mine.reload();
  };
  const pick = (s: string, d: Draft | null = null) => {
    setSymbol(s);
    setDraft(d);
    setDone(null);
    setTab("new");
  };
  const signOut = async () => {
    try {
      await api("/api/analyst/logout", { method: "POST" });
    } finally {
      onSignOut();
    }
  };
  const item = desk.data?.items.find((i) => i.symbol === symbol) ?? null;

  return (
    <div className="an">
      <header className="adm-top an-top">
        <span className="an-brand">
          <LogoMark size={22} />
          <span className="adm-brand__w serif">tudumm</span>
          <span className="adm-brand__tag mono">research</span>
        </span>
        <span className="an-who">
          {me.name}
          {me.regNo && <span className="mono t3"> · {me.regNo}</span>}
        </span>
        <button type="button" className="btn btn--sm btn--ghost" onClick={signOut}>
          <LogOut size={14} aria-hidden="true" /> Sign out
        </button>
      </header>
      <main className="adm-page an-page">
        <PageHead eyebrow="Research desk" title="Publish a call">
          <p className="t2">
            Score the five research layers, set the levels, then publish. {me.approvalRequired ? "The owner reviews each call before users see it." : "Users see it straight away."} Published calls go on the public ledger and
            can't be edited, only closed.
          </p>
        </PageHead>
        <Tabs
          label="Desk"
          value={tab}
          onChange={setTab}
          tabs={[
            { key: "new", label: "New call" },
            { key: "calls", label: "My calls and drafts", count: mine.data ? mine.data.calls.length + mine.data.drafts.length : undefined },
          ]}
        />
        {done && (
          <div className="adm-banner adm-banner--ok" role="status">
            <b>{done.held ? `${done.symbol} sent for approval` : `${done.symbol} published`}</b>
            <span className="mono">{done.id}</span>
            <span>{done.held ? "Users will see it once the owner releases it." : done.status === "active" ? "The price is in your entry zone, so the call is active." : "Waiting for the price to reach your entry zone."}</span>
            <button type="button" className="btn btn--sm btn--ghost" onClick={() => setDone(null)}>
              Dismiss
            </button>
          </div>
        )}
        {tab === "new" ? (
          <div className="an-grid">
            <Section title="Instruments" flush className="an-list">
              <Async q={desk} label="Loading instruments">
                {(d) => <Picker items={d.items} value={symbol} onPick={(s) => pick(s)} />}
              </Async>
            </Section>
            {item ? (
              <Composer
                key={`${item.symbol}:${draft?.id ?? "new"}`}
                item={item}
                me={me}
                draft={draft}
                onSaved={mine.reload}
                onPublished={(r) => {
                  setDone({ ...r, symbol: item.symbol });
                  setSymbol(null);
                  setDraft(null);
                  refresh();
                  window.scrollTo(0, 0);
                }}
              />
            ) : (
              <div className="adm-card">
                <Empty title="Pick an instrument to start.">Each one can have a single open call at a time, from the engine or an analyst.</Empty>
              </div>
            )}
          </div>
        ) : (
          <Async q={mine} label="Loading your calls">
            {(d) => <Mine calls={d.calls} drafts={d.drafts} onOpen={(x) => pick(x.symbol, x)} onChange={refresh} />}
          </Async>
        )}
      </main>
    </div>
  );
}

function Picker({ items, value, onPick }: { items: DeskItem[]; value: string | null; onPick: (s: string) => void }) {
  return (
    <ul className="an-pick">
      {items.map((i) => (
        <li key={i.symbol}>
          <button type="button" className="an-pick__b" aria-pressed={value === i.symbol} onClick={() => onPick(i.symbol)}>
            <span>
              <b className="mono">{i.symbol}</b>
              <span className="t3 an-pick__n">{i.name}</span>
            </span>
            <span className="an-pick__r">
              <span className="mono">{i.price === null ? "no price" : i.price.toLocaleString("en-US", { minimumFractionDigits: Math.min(i.decimals, 2), maximumFractionDigits: i.decimals })}</span>
              {i.openCall ? <Pill tone="info">{i.openCall.mine ? "your call open" : `${i.openCall.by} call open`}</Pill> : i.paused ? <Pill tone="warn">paused</Pill> : i.price === null ? null : i.stale ? <Pill tone="warn">old price</Pill> : <Pill tone="ok">available</Pill>}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

const TONE: Record<string, Tone> = { active: "ok", pending: "info", t1_hit: "ok", closed: "neutral" };
const STATUS: Record<string, string> = { active: "active", pending: "waiting for entry", t1_hit: "target 1 hit", closed: "closed" };

function Mine({ calls, drafts, onOpen, onChange }: { calls: Call[]; drafts: Draft[]; onOpen: (d: Draft) => void; onChange: () => void }) {
  const now = useNow(60_000);
  const [target, setTarget] = useState<Call | null>(null);
  const close = useMutation(async (id: string, reason: string) => api(`/api/analyst/signals/${encodeURIComponent(id)}/close`, { method: "POST", body: { reason } }));
  const del = useMutation(async (id: string) => api(`/api/analyst/drafts/${id}`, { method: "DELETE" }));
  const [drop, setDrop] = useState<Draft | null>(null);
  return (
    <>
      <Section title="Drafts" meta="only you can see these" flush>
        {drafts.length === 0 ? (
          <Empty title="No drafts." />
        ) : (
          <table className="dtable adm-table">
            <tbody>
              {drafts.map((d) => (
                <tr key={d.id}>
                  <td className="mono">
                    <b>{d.symbol}</b>
                  </td>
                  <td className="t2">saved {ago(d.updatedAt, now)}</td>
                  <td className="r">
                    <span className="adm-inline">
                      <button type="button" className="btn btn--sm" onClick={() => onOpen(d)}>
                        Continue
                      </button>
                      <button type="button" className="btn btn--sm btn--ghost" onClick={() => (del.reset(), setDrop(d))}>
                        Delete
                      </button>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>
      <Section title="Calls" meta="latest 100" flush>
        {calls.length === 0 ? (
          <Empty title="You haven't published a call yet." />
        ) : (
          <div className="scroll-x">
            <table className="dtable adm-table">
              <thead>
                <tr>
                  <th>Call</th>
                  <th>Status</th>
                  <th className="r">Entry</th>
                  <th className="r">Stop</th>
                  <th className="r">Targets</th>
                  <th className="r">Result</th>
                  <th>Issued</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {calls.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <span className="adm-sig">
                        <b className="mono">
                          {c.symbol} <span className={c.direction === "LONG" ? "c-long" : "c-short"}>{c.direction}</span>
                        </b>
                        <span className="mono t3">{c.id}</span>
                      </span>
                    </td>
                    <td>
                      {c.held ? <Pill tone="warn">awaiting approval</Pill> : <Pill tone={TONE[c.status] ?? "neutral"}>{c.outcome === "invalidated" ? "closed early" : (c.outcome ?? STATUS[c.status] ?? c.status)}</Pill>}
                    </td>
                    <td className="r mono">
                      {c.entryLow}–{c.entryHigh}
                    </td>
                    <td className="r mono">{c.stop}</td>
                    <td className="r mono">
                      {c.target1} / {c.target2}
                    </td>
                    <td className="r mono">{c.r === null ? "—" : signed(c.r, 2, "R")}</td>
                    <td className="t2" title={dateTime(c.issuedAt)}>
                      {ago(c.issuedAt, now)}
                    </td>
                    <td className="r">
                      {c.status !== "closed" && (
                        <button type="button" className="btn btn--sm adm-btn-danger" onClick={() => (close.reset(), setTarget(c))}>
                          Close
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
      <ConfirmDialog
        open={target !== null}
        title={target ? `Close ${target.symbol} early?` : ""}
        tone="danger"
        confirmLabel="Close call"
        reason={{ required: true, label: "Why are you closing it?", placeholder: "e.g. Results came in weaker than the thesis assumed" }}
        onConfirm={async (reason) => {
          if (target && (await close.run(target.id, reason))) {
            setTarget(null);
            onChange();
          }
        }}
        onClose={() => setTarget(null)}
        pending={close.pending}
        error={close.error}
      >
        <p>{target?.status === "pending" ? "The entry hasn't filled, so it closes at 0R." : "It closes at the latest price and that result counts in your record."} This can't be undone.</p>
      </ConfirmDialog>
      <ConfirmDialog
        open={drop !== null}
        title={drop ? `Delete the ${drop.symbol} draft?` : ""}
        tone="danger"
        confirmLabel="Delete draft"
        onConfirm={async () => {
          if (drop && (await del.run(drop.id))) {
            setDrop(null);
            onChange();
          }
        }}
        onClose={() => setDrop(null)}
        pending={del.pending}
        error={del.error}
      />
    </>
  );
}
