import { useState, type ReactNode } from "react";
import { api } from "../admin/api";
import { ago, signed } from "../admin/format";
import { useMutation, useNow } from "../admin/hooks";
import { ConfirmDialog, ErrorNote, Pill, Section } from "../admin/ui";
import { agreeCount, emptyForm, fromDraft, LAYERS, problems, rr, toBody, type AnalystMe, type DeskItem, type Draft, type Form, type LayerId } from "./form";

const LEVEL_FIELDS = [
  ["entryLow", "Entry from"],
  ["entryHigh", "Entry to"],
  ["stop", "Stop"],
  ["target1", "Target 1"],
  ["target2", "Target 2"],
] as const;

export function Composer({ item, me, draft, onSaved, onPublished }: { item: DeskItem; me: AnalystMe; draft: Draft | null; onSaved: () => void; onPublished: (r: { id: string; status: string; held: boolean }) => void }) {
  const [f, setF] = useState<Form>(() => (draft ? fromDraft(item, draft.form) : emptyForm(item)));
  const [draftId, setDraftId] = useState<string | null>(draft?.id ?? null);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const now = useNow(30_000);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => {
    setF((p) => ({ ...p, [k]: v }));
    setSavedAt(null);
  };
  const setLayer = (l: LayerId, v: Partial<Form["layers"][LayerId]>) => set("layers", { ...f.layers, [l]: { ...f.layers[l], ...v } });

  const save = useMutation(async () => {
    const r = await api<{ id: string; updatedAt: string }>(draftId ? `/api/analyst/drafts/${draftId}` : "/api/analyst/drafts", { method: draftId ? "PUT" : "POST", body: toBody(item.symbol, f) });
    setDraftId(r.id);
    setSavedAt(r.updatedAt);
    onSaved();
  });
  const publish = useMutation(async () => api<{ id: string; status: string; held: boolean }>("/api/analyst/publish", { method: "POST", body: { ...toBody(item.symbol, f), draftId } }));

  const todo = problems(f, item, me.rules);
  const agree = agreeCount(f, me.rules.agreeScore);
  const bar = item.timeframe === "4H" ? "4-hour bars" : "trading days";
  const e = item.engine;
  // the engine scores layers for the direction it was considering; flip them if the analyst disagrees
  const flip = e?.candidate && e.candidate !== f.direction ? -1 : 1;

  return (
    <div className="an-comp">
      <Section
        title={
          <>
            <span className="mono">{item.symbol}</span> <span className="t2">{item.name}</span>
          </>
        }
        actions={
          <a className="adm-link" href={`/app/i/${encodeURIComponent(item.symbol)}`} target="_blank" rel="noreferrer">
            Chart, option chain and fundamentals ↗
          </a>
        }
      >
        <div className="an-row">
          <div className="an-price">
            <span className="mono an-price__v">{item.price ?? "—"}</span>
            <span className="t3">
              {item.currency}
              {item.changePct !== null && <span className={`mono ${item.changePct >= 0 ? "c-long" : "c-short"}`}> {signed(item.changePct, 2, "%")}</span>}
              {item.asOf && ` · ${item.freshness}, ${ago(item.asOf, now)}`}
            </span>
          </div>
          <div className="an-dir" role="group" aria-label="Direction">
            {(["LONG", "SHORT"] as const).map((d) => (
              <button key={d} type="button" className={`btn an-dir__b an-dir__b--${d.toLowerCase()}`} aria-pressed={f.direction === d} onClick={() => set("direction", d)}>
                {d === "LONG" ? "▲ Long" : "▼ Short"}
              </button>
            ))}
          </div>
        </div>
      </Section>

      <Section title="Research layers" meta={`${agree} of ${me.rules.minAgree} needed at +${me.rules.agreeScore} or more`}>
        <p className="t3 an-help">Score how strongly each layer supports going {f.direction.toLowerCase()}: +100 fully supports, −100 fully against. Your evidence is shown to users.</p>
        {LAYERS.map((l) => {
          const x = f.layers[l.id];
          const es = e?.layers[l.id];
          const reading = e?.layerDetail[l.id];
          const score = es === null || es === undefined || !e?.candidate ? null : es * flip;
          return (
            <fieldset key={l.id} className="an-layer">
              <legend>{l.label}</legend>
              <div className="an-layer__score">
                <input type="range" min={-100} max={100} step={5} value={x.score ?? 0} disabled={x.score === null} onChange={(ev) => setLayer(l.id, { score: Number(ev.target.value) })} aria-label={`${l.label} score`} />
                <output className={`mono ${x.score === null ? "t3" : x.score >= me.rules.agreeScore ? "c-long" : x.score <= -me.rules.agreeScore ? "c-short" : ""}`}>{x.score === null ? "—" : x.score > 0 ? `+${x.score}` : x.score}</output>
                <label className="an-check">
                  <input type="checkbox" checked={x.score === null} onChange={(ev) => setLayer(l.id, { score: ev.target.checked ? null : 0 })} /> Not used
                </label>
              </div>
              <textarea
                className="input adm-textarea"
                rows={2}
                maxLength={600}
                value={x.note}
                placeholder={x.score === null ? "Why it isn't used, e.g. No earnings for an index" : l.hint}
                onChange={(ev) => setLayer(l.id, { note: ev.target.value })}
                aria-label={`${l.label} evidence`}
              />
              {reading && (
                <p className="an-layer__eng t3">
                  <b>Engine{score !== null ? ` ${score > 0 ? "+" : ""}${score}` : ""}:</b> {reading}
                </p>
              )}
            </fieldset>
          );
        })}
        {e && <p className="t3">Engine readings are from {ago(e.evaluatedAt, now)}{e.candidate ? `, when it leaned ${e.candidate.toLowerCase()}` : ""}.</p>}
      </Section>

      <Section title="Levels and horizon" meta={rr(f, "target1") !== null ? `T1 ${rr(f, "target1")!.toFixed(2)}R · T2 ${rr(f, "target2")?.toFixed(2) ?? "—"}R` : undefined}>
        <div className="an-levels">
          {LEVEL_FIELDS.map(([k, label]) => (
            <Field key={k} label={label}>
              <input className="input mono" type="number" inputMode="decimal" step="any" min={0} value={f[k]} onChange={(ev) => set(k, ev.target.value)} />
            </Field>
          ))}
          <Field label="Entry window" hint={bar}>
            <input className="input mono" type="number" min={1} max={me.rules.maxBars} value={f.pendingBars} onChange={(ev) => set("pendingBars", ev.target.value)} />
          </Field>
          <Field label="Expires after" hint={bar}>
            <input className="input mono" type="number" min={1} max={me.rules.maxBars} value={f.expiryBars} onChange={(ev) => set("expiryBars", ev.target.value)} />
          </Field>
          <Field label="Confidence" hint={`${f.confidence}%`}>
            <input type="range" min={50} max={90} step={1} value={f.confidence} onChange={(ev) => set("confidence", Number(ev.target.value))} />
          </Field>
        </div>
        <p className="t3 an-help">At target 1 the stop moves to breakeven. The call closes at target 2, the stop, or expiry.</p>
      </Section>

      <Section title="Thesis and disclosure">
        <div className="an-stack">
          <Field label="Thesis" hint={`${f.thesis.trim().length}/2000`}>
            <textarea className="input adm-textarea" rows={5} maxLength={2000} value={f.thesis} onChange={(ev) => set("thesis", ev.target.value)} placeholder="Why this trade, why now, and what the layers add up to" />
          </Field>
          <Field label="What would invalidate it">
            <input className="input" maxLength={500} value={f.invalidation} onChange={(ev) => set("invalidation", ev.target.value)} placeholder="e.g. A daily close below the breakout base" />
          </Field>
          <fieldset className="an-hold">
            <legend>Do you hold a position in {item.symbol}?</legend>
            {([[false, "No"], [true, "Yes"]] as const).map(([v, label]) => (
              <label key={label} className="an-check">
                <input type="radio" name="holds" checked={f.holdsPosition === v} onChange={() => set("holdsPosition", v)} /> {label}
              </label>
            ))}
          </fieldset>
          <Field label="Disclosure" hint={f.holdsPosition ? "required, shown to users" : "optional, shown to users"}>
            <input className="input" maxLength={400} value={f.disclosure} onChange={(ev) => set("disclosure", ev.target.value)} placeholder="e.g. Holds shares bought in October; no other interest" />
          </Field>
        </div>
      </Section>

      <div className="adm-card an-act">
        {todo.length > 0 ? (
          <div>
            <b>Before you can publish</b>
            <ul>
              {todo.map((t) => (
                <li key={t}>{t}</li>
              ))}
            </ul>
          </div>
        ) : (
          <div>
            <Pill tone="ok">Ready to publish</Pill>
          </div>
        )}
        {save.error ? <ErrorNote error={save.error} compact /> : null}
        <div className="an-act__b">
          {savedAt && <span className="t3">Draft saved</span>}
          <button type="button" className="btn" onClick={() => void save.run()} disabled={save.pending}>
            {save.pending ? "Saving…" : "Save draft"}
          </button>
          <button type="button" className="btn btn--primary" disabled={todo.length > 0} onClick={() => (publish.reset(), setConfirm(true))}>
            {me.approvalRequired ? "Send for approval" : "Publish call"}
          </button>
        </div>
      </div>

      <ConfirmDialog
        open={confirm}
        title={`${me.approvalRequired ? "Send" : "Publish"} ${f.direction.toLowerCase()} call on ${item.symbol}?`}
        confirmLabel={me.approvalRequired ? "Send for approval" : "Publish to users"}
        onConfirm={async () => {
          const r = await publish.run();
          if (r) {
            setConfirm(false);
            onPublished(r);
          }
        }}
        onClose={() => setConfirm(false)}
        pending={publish.pending}
        error={publish.error}
      >
        <p className="mono">
          Entry {f.entryLow}–{f.entryHigh} · stop {f.stop} · targets {f.target1} / {f.target2} · last price {item.price}
        </p>
        <p>
          {me.approvalRequired ? "Once released, it" : "It"} appears under your name{me.regNo ? ` (${me.regNo})` : ""} and goes on the public ledger. You can't edit it afterwards, only close it early.
        </p>
      </ConfirmDialog>
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>
        {label}
        {hint && <span className="t3"> · {hint}</span>}
      </span>
      {children}
    </label>
  );
}
