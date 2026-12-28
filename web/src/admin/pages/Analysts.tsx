import { useState, type FormEvent } from "react";
import { api } from "../api";
import { ago, int, pct, signed } from "../format";
import { useApi, useMutation, useNow } from "../hooks";
import { Async, ConfirmDialog, CopyButton, Empty, ErrorNote, PageHead, Pill, Refreshed, Section } from "../ui";

interface Analyst {
  id: string;
  name: string;
  regNo: string | null;
  status: "active" | "disabled";
  lastLoginAt: string | null;
  calls: number;
  open: number;
  closed: number;
  wins: number;
  totalR: number | null;
}

export default function Analysts() {
  const q = useApi<{ items: Analyst[] }>("/api/admin/analysts");
  const now = useNow(60_000);
  const [name, setName] = useState("");
  const [regNo, setRegNo] = useState("");
  const [key, setKey] = useState<{ name: string; key: string } | null>(null);
  const [target, setTarget] = useState<{ a: Analyst; kind: "key" | "status" } | null>(null);
  const [edit, setEdit] = useState<Analyst | null>(null);
  const url = `${window.location.origin}/analyst`;

  const create = useMutation(async () => api<{ key: string }>("/api/admin/analysts", { method: "POST", body: { name, regNo } }));
  const act = useMutation(async (a: Analyst, kind: "key" | "status") =>
    kind === "key"
      ? api<{ key?: string }>(`/api/admin/analysts/${a.id}/key`, { method: "POST" })
      : api<{ key?: string }>(`/api/admin/analysts/${a.id}`, { method: "PATCH", body: { status: a.status === "active" ? "disabled" : "active" } }),
  );
  const patch = useMutation(async (a: Analyst) => api(`/api/admin/analysts/${a.id}`, { method: "PATCH", body: { name: a.name, regNo: a.regNo ?? "" } }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const r = await create.run();
    if (!r) return;
    setKey({ name, key: r.key });
    setName("");
    setRegNo("");
    q.reload();
  };

  return (
    <>
      <PageHead eyebrow="Research" title="Analysts" actions={<Refreshed fetchedAt={q.fetchedAt} refreshing={q.refreshing} onRefresh={q.reload} />}>
        <p className="t2">
          Analysts publish calls at <span className="mono">{url}</span>. They can't see users or anything else in this console. To review calls before they go live, turn on <span className="mono">require_signal_approval</span> in Content, then
          release them from Engine. That setting also holds engine calls.
        </p>
      </PageHead>

      {key && (
        <div className="adm-banner adm-banner--ok" role="status">
          <b>Access key for {key.name}</b>
          <span className="an-key">
            <code className="mono">{key.key}</code>
            <CopyButton text={key.key} label="Copy key" />
          </span>
          <span>Shown only once. Send it privately, along with the sign-in link.</span>
          <button type="button" className="btn btn--sm btn--ghost" onClick={() => setKey(null)}>
            I've saved it
          </button>
        </div>
      )}

      <Section title="Add an analyst">
        <form className="adm-form2" onSubmit={submit}>
          <label className="field">
            <span>Name, shown on their calls</span>
            <input className="input" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} required minLength={2} />
          </label>
          <label className="field">
            <span>
              Registration number <span className="t3">e.g. SEBI RA; shown on their calls</span>
            </span>
            <input className="input mono" value={regNo} maxLength={40} onChange={(e) => setRegNo(e.target.value)} />
          </label>
          {create.error ? <ErrorNote error={create.error} compact /> : null}
          <div>
            <button type="submit" className="btn btn--primary" disabled={create.pending || name.trim().length < 2}>
              {create.pending ? "Adding…" : "Add and create key"}
            </button>
          </div>
        </form>
      </Section>

      <Section title="Analysts" flush>
        <Async q={q} label="Loading analysts">
          {(d) =>
            d.items.length === 0 ? (
              <Empty title="No analysts yet." />
            ) : (
              <div className="scroll-x">
                <table className="dtable adm-table">
                  <thead>
                    <tr>
                      <th>Analyst</th>
                      <th>Access</th>
                      <th className="r">Calls</th>
                      <th className="r">Open</th>
                      <th className="r">Win rate</th>
                      <th className="r">Total R</th>
                      <th>Last sign-in</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {d.items.map((a) => (
                      <tr key={a.id}>
                        <td>
                          <span className="adm-sig">
                            <b>{a.name}</b>
                            <span className="mono t3">{a.regNo ?? "no registration number"}</span>
                          </span>
                        </td>
                        <td>
                          <Pill tone={a.status === "active" ? "ok" : "bad"}>{a.status}</Pill>
                        </td>
                        <td className="r mono">{int(a.calls)}</td>
                        <td className="r mono">{int(a.open)}</td>
                        <td className="r mono">{a.closed ? pct(a.wins / a.closed, 0) : "—"}</td>
                        <td className="r mono">{a.totalR === null ? "—" : signed(a.totalR, 2, "R")}</td>
                        <td className="t2">{a.lastLoginAt ? ago(a.lastLoginAt, now) : "never"}</td>
                        <td className="r">
                          <span className="adm-inline">
                            <button type="button" className="btn btn--sm" onClick={() => (patch.reset(), setEdit({ ...a }))}>
                              Edit
                            </button>
                            <button type="button" className="btn btn--sm" onClick={() => (act.reset(), setTarget({ a, kind: "key" }))}>
                              New key
                            </button>
                            <button type="button" className={`btn btn--sm${a.status === "active" ? " adm-btn-danger" : ""}`} onClick={() => (act.reset(), setTarget({ a, kind: "status" }))}>
                              {a.status === "active" ? "Disable" : "Enable"}
                            </button>
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          }
        </Async>
      </Section>

      <ConfirmDialog
        open={target !== null}
        title={target ? (target.kind === "key" ? `Create a new key for ${target.a.name}?` : `${target.a.status === "active" ? "Disable" : "Enable"} ${target.a.name}?`) : ""}
        tone={target?.kind === "status" && target.a.status === "active" ? "danger" : "primary"}
        confirmLabel={target?.kind === "key" ? "Create new key" : target?.a.status === "active" ? "Disable access" : "Enable access"}
        onConfirm={async () => {
          if (!target) return;
          const r = await act.run(target.a, target.kind);
          if (!r) return;
          if (r.key) setKey({ name: target.a.name, key: r.key });
          setTarget(null);
          q.reload();
        }}
        onClose={() => setTarget(null)}
        pending={act.pending}
        error={act.error}
      >
        <p>
          {target?.kind === "key"
            ? "The old key stops working and they're signed out everywhere."
            : target?.a.status === "active"
              ? "They're signed out and can't publish. Their open calls keep running; close those from Engine if needed."
              : "Their existing key works again."}
        </p>
      </ConfirmDialog>
      <ConfirmDialog
        open={edit !== null}
        title="Edit analyst"
        confirmLabel="Save"
        canConfirm={(edit?.name.trim().length ?? 0) >= 2}
        onConfirm={async () => {
          if (edit && (await patch.run(edit))) {
            setEdit(null);
            q.reload();
          }
        }}
        onClose={() => setEdit(null)}
        pending={patch.pending}
        error={patch.error}
      >
        {edit && (
          <>
            <label className="field">
              <span>Name</span>
              <input className="input" value={edit.name} maxLength={80} onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
            </label>
            <label className="field">
              <span>Registration number</span>
              <input className="input mono" value={edit.regNo ?? ""} maxLength={40} onChange={(e) => setEdit({ ...edit, regNo: e.target.value })} />
            </label>
            <p className="t3">Applies to new calls. Calls already published keep the details they were published with.</p>
          </>
        )}
      </ConfirmDialog>
    </>
  );
}
