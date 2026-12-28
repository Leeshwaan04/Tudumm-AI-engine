// Draft form state + the same checks the API runs (worker/src/market/analyst.ts), for instant feedback.
// The API stays the authority: it re-validates against the live price at the moment of publishing.
export const LAYERS = [
  { id: "price", label: "Price & structure", hint: "Trend, levels, breakout or pullback, volume at price" },
  { id: "flow", label: "Order flow", hint: "Delivery, volume, bids and offers, block deals" },
  { id: "derivatives", label: "Derivatives", hint: "OI build-up, PCR, option walls, IV, funding" },
  { id: "fundamentals", label: "Fundamentals", hint: "Earnings, valuation, sector and company news" },
  { id: "context", label: "Context & sentiment", hint: "Macro, index trend, VIX, event risk" },
] as const;
export type LayerId = (typeof LAYERS)[number]["id"];

export interface EngineReading {
  evaluatedAt: string;
  candidate: "LONG" | "SHORT" | null;
  regime: string | null;
  layers: Partial<Record<LayerId, number | null>>;
  layerDetail: Partial<Record<LayerId, string>>;
  thesis: string;
}
export interface DeskItem {
  symbol: string;
  name: string;
  market: string;
  currency: string;
  decimals: number;
  price: number | null;
  changePct: number | null;
  asOf: string | null;
  stale: boolean;
  freshness: string;
  timeframe: string;
  style: string;
  expiryBars: number;
  pendingBars: number;
  paused: boolean;
  openCall: { id: string; status: string; held: boolean; direction: string; by: string; mine: boolean } | null;
  engine: EngineReading | null;
}
export interface AnalystMe {
  name: string;
  regNo: string | null;
  expiresAt: string;
  approvalRequired: boolean;
  rules: { minAgree: number; agreeScore: number; maxBars: number };
}
export interface Call {
  id: string;
  symbol: string;
  status: string;
  direction: "LONG" | "SHORT";
  entryLow: number;
  entryHigh: number;
  stop: number;
  target1: number;
  target2: number;
  confidence: number;
  issuedAt: string;
  thesis: string;
  held: boolean;
  published: boolean;
  outcome: string | null;
  exitPrice: number | null;
  r: number | null;
  closedAt: string | null;
}
export interface Draft {
  id: string;
  symbol: string;
  updatedAt: string;
  form: Record<string, unknown>;
}

export const LEVELS = ["entryLow", "entryHigh", "stop", "target1", "target2"] as const;
type Level = (typeof LEVELS)[number];

export interface Form extends Record<Level, string> {
  direction: "LONG" | "SHORT";
  confidence: number;
  expiryBars: string;
  pendingBars: string;
  layers: Record<LayerId, { score: number | null; note: string }>;
  thesis: string;
  invalidation: string;
  holdsPosition: boolean | null;
  disclosure: string;
}

export function emptyForm(i: DeskItem): Form {
  return {
    direction: i.engine?.candidate ?? "LONG",
    entryLow: "",
    entryHigh: "",
    stop: "",
    target1: "",
    target2: "",
    confidence: 60,
    expiryBars: String(i.expiryBars),
    pendingBars: String(i.pendingBars),
    layers: Object.fromEntries(LAYERS.map((l) => [l.id, { score: 0, note: "" }])) as Form["layers"],
    thesis: "",
    invalidation: "",
    holdsPosition: null,
    disclosure: "",
  };
}

const text = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

/** Restore a saved draft; anything missing or malformed falls back to the empty form. */
export function fromDraft(i: DeskItem, d: Record<string, unknown>): Form {
  const f = emptyForm(i);
  if (d.direction === "LONG" || d.direction === "SHORT") f.direction = d.direction;
  for (const k of LEVELS) f[k] = text(d[k]);
  if (typeof d.confidence === "number") f.confidence = d.confidence;
  f.expiryBars = text(d.expiryBars) || f.expiryBars;
  f.pendingBars = text(d.pendingBars) || f.pendingBars;
  const ls = (d.layers && typeof d.layers === "object" ? d.layers : {}) as Record<string, { score?: unknown; note?: unknown } | undefined>;
  for (const l of LAYERS) {
    const x = ls[l.id];
    if (x) f.layers[l.id] = { score: typeof x.score === "number" ? x.score : null, note: text(x.note) };
  }
  f.thesis = text(d.thesis);
  f.invalidation = text(d.invalidation);
  if (typeof d.holdsPosition === "boolean") f.holdsPosition = d.holdsPosition;
  f.disclosure = text(d.disclosure);
  return f;
}

const n = (s: string) => (s.trim() === "" ? NaN : Number(s));

export function toBody(symbol: string, f: Form) {
  return {
    ...f,
    symbol,
    ...Object.fromEntries([...LEVELS, "expiryBars" as const, "pendingBars" as const].map((k) => [k, Number.isFinite(n(f[k])) ? n(f[k]) : null])),
  };
}

export const agreeCount = (f: Form, at: number) => LAYERS.filter((l) => (f.layers[l.id].score ?? -100) >= at).length;

export function rr(f: Form, target: "target1" | "target2"): number | null {
  const mid = (n(f.entryLow) + n(f.entryHigh)) / 2;
  const v = Math.abs(n(f[target]) - mid) / Math.abs(mid - n(f.stop));
  return Number.isFinite(v) ? v : null;
}

/** What still blocks publishing, in the order the form shows it. */
export function problems(f: Form, i: DeskItem, rules: AnalystMe["rules"]): string[] {
  const out: string[] = [];
  if (i.openCall) out.push(`${i.symbol} already has an open call from ${i.openCall.mine ? "you" : i.openCall.by === "engine" ? "the engine" : i.openCall.by}.`);
  if (i.paused) out.push(`Analyst calls are paused for ${i.market}.`);
  if (i.price === null) out.push(`There's no price for ${i.symbol} yet.`);
  const agree = agreeCount(f, rules.agreeScore);
  if (agree < rules.minAgree) out.push(`${agree} of ${rules.minAgree} required layers score +${rules.agreeScore} or more.`);
  const thin = LAYERS.filter((l) => f.layers[l.id].note.trim().length < (f.layers[l.id].score === null ? 3 : 10));
  if (thin.length) out.push(`Add evidence for: ${thin.map((l) => l.label).join(", ")}.`);
  const [lo, hi, st, t1, t2] = LEVELS.map((k) => n(f[k])) as [number, number, number, number, number];
  if (![lo, hi, st, t1, t2].every((x) => x > 0)) out.push("Fill in all five price levels.");
  else {
    const s = f.direction === "LONG" ? 1 : -1;
    const [near, far] = s === 1 ? [lo, hi] : [hi, lo];
    if (lo > hi) out.push("Entry from must not be above entry to.");
    else if ((near - st) * s <= 0) out.push(`Stop must be ${s === 1 ? "below" : "above"} the entry zone.`);
    else if ((t1 - far) * s <= 0) out.push(`Target 1 must be ${s === 1 ? "above" : "below"} the entry zone.`);
    else if ((t2 - t1) * s <= 0) out.push(`Target 2 must be beyond target 1.`);
    else if (i.price !== null && (i.price - st) * s <= 0) out.push("The price is already through the stop.");
    else if (i.price !== null && (t1 - i.price) * s <= 0) out.push("The price is already at target 1.");
  }
  for (const [k, label] of [["pendingBars", "Entry window"], ["expiryBars", "Expiry"]] as const) {
    const v = n(f[k]);
    if (!Number.isInteger(v) || v < 1 || v > rules.maxBars) out.push(`${label} must be 1 to ${rules.maxBars} bars.`);
  }
  if (f.thesis.trim().length < 40) out.push("Write the thesis (at least 40 characters).");
  if (f.invalidation.trim().length < 10) out.push("Say what would invalidate the call.");
  if (f.holdsPosition === null) out.push("State whether you hold a position.");
  else if (f.holdsPosition && f.disclosure.trim().length < 5) out.push("Describe the position you hold.");
  return out;
}
