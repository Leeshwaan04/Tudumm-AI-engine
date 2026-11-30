import type { QuoteRow, SnapshotRow } from "../../worker/src/market/types.ts";
import { buildChainSnapshot } from "../../worker/src/market/snapshots.ts";
import type { ChainSnapshot } from "../../worker/src/market/snapshots.ts";
import type { FpOpenInterest, FpScrip, FpTick } from "./fivepaisa.ts";
import { parseNetDate } from "./fivepaisa.ts";
import type { ScripRow } from "./india.ts";
import { istYmd } from "./india.ts";

const UNDERLYINGS = ["NIFTY", "BANKNIFTY"] as const;
const MAX_INDEX_DERIVATIVE_CONTRACTS = 500;
const MAX_OPTION_STRIKES_PER_INDEX = 50;

export interface IndiaDerivativeContract {
  underlying: (typeof UNDERLYINGS)[number];
  kind: "future" | "option";
  expiry: string;
  strike: number | null;
  optionType: "CE" | "PE" | null;
  lotSize: number | null;
  listedOptionCount: number;
  scrip: FpScrip;
}

function expiryYmd(value: string): string | null {
  const m = /(\d{4})[-/]?(\d{2})[-/]?(\d{2})/.exec(value);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
}

function belongsTo(row: ScripRow, underlying: string): boolean {
  return row.scripData.startsWith(`${underlying}_`) || row.names.some((name) => name === underlying || name.startsWith(`${underlying} `));
}

/** Selects the nearest-to-spot option strikes for each index, plus its nearest future. */
export function selectNseIndexDerivatives(rows: ScripRow[], nowMs: number, spots: ReadonlyMap<string, number>): IndiaDerivativeContract[] {
  const today = istYmd(nowMs);
  const active = rows
    .filter((r) => r.exch === "N" && r.exchType === "D")
    .map((row) => ({ row, expiry: expiryYmd(row.expiry) }))
    .filter((x): x is { row: ScripRow; expiry: string } => !!x.expiry && x.expiry >= today);
  const selected: IndiaDerivativeContract[] = [];

  for (const underlying of UNDERLYINGS) {
    const candidates = active.filter(({ row }) => belongsTo(row, underlying));
    const optionRows = candidates.filter(({ row }) => row.scripType === "CE" || row.scripType === "PE");
    const optionExpiry = optionRows.map((x) => x.expiry).sort()[0];
    const listedOptions = optionRows.flatMap((x) => {
      const strike = x.row.strikeRate;
      return x.expiry === optionExpiry && typeof strike === "number" && Number.isFinite(strike) && strike > 0 ? [{ ...x, strike }] : [];
    });
    const listedOptionCount = listedOptions.length;
    const spot = spots.get(underlying);
    const validSpot = typeof spot === "number" && Number.isFinite(spot) && spot > 0 ? spot : null;
    if (listedOptionCount && validSpot !== null) {
      const strikes = [...new Set(listedOptions.map((x) => x.strike))]
        .sort((a, b) => Math.abs(a - validSpot) - Math.abs(b - validSpot) || a - b)
        .slice(0, MAX_OPTION_STRIKES_PER_INDEX);
      const strikeSet = new Set(strikes);
      for (const { row, expiry, strike } of listedOptions) {
        if (!strikeSet.has(strike)) continue;
        const optionType = row.scripType === "CE" ? "CE" : row.scripType === "PE" ? "PE" : null;
        if (!optionType) continue;
        selected.push({
          underlying,
          kind: "option",
          expiry,
          strike,
          optionType,
          lotSize: row.lotSize,
          listedOptionCount,
          scrip: { exch: "N", exchType: "D", code: row.code },
        });
      }
    }

    const futures = candidates.filter(({ row }) => row.scripType === "XX");
    const futureExpiry = futures.map((x) => x.expiry).sort()[0];
    for (const { row, expiry } of futures.filter((x) => x.expiry === futureExpiry)) {
      selected.push({
        underlying,
        kind: "future",
        expiry,
        strike: null,
        optionType: null,
        lotSize: row.lotSize,
        listedOptionCount,
        scrip: { exch: "N", exchType: "D", code: row.code },
      });
    }
  }

  if (selected.length > MAX_INDEX_DERIVATIVE_CONTRACTS) {
    throw new Error(`selected NIFTY/BANKNIFTY contracts exceed the local ${MAX_INDEX_DERIVATIVE_CONTRACTS}-subscription guard (${selected.length})`);
  }
  return selected;
}

interface LiveContractQuote {
  price: number;
  bid: number | null;
  ask: number | null;
  volume: number | null;
  asOf: string;
}

function quoteFromTick(tick: FpTick, nowMs: number): LiveContractQuote | null {
  const price = Number(tick.LastRate);
  if (!Number.isFinite(price) || price <= 0) return null;
  const tickMs = parseNetDate(tick.TickDt);
  if (tickMs === null || tickMs > nowMs || nowMs - tickMs > 30_000) return null;
  const positive = (v: unknown) => Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null;
  return {
    price,
    bid: positive(tick.BidRate),
    ask: positive(tick.OffRate),
    volume: Number.isFinite(Number(tick.TotalQty)) && Number(tick.TotalQty) >= 0 ? Number(tick.TotalQty) : null,
    asOf: new Date(tickMs).toISOString(),
  };
}

export class IndiaDerivativesBook {
  readonly contracts: IndiaDerivativeContract[];
  private byToken: Map<number, IndiaDerivativeContract>;
  private quotes = new Map<number, LiveContractQuote>();
  private openInterest = new Map<number, { value: number; receivedAt: number }>();
  private dirty = new Set<string>();

  constructor(contracts: IndiaDerivativeContract[]) {
    this.contracts = contracts;
    this.byToken = new Map(contracts.map((c) => [c.scrip.code, c]));
  }

  apply(ticks: FpTick[], nowMs: number): void {
    for (const tick of ticks) {
      const token = Number(tick.Token);
      const contract = this.byToken.get(token);
      if (!contract) continue;
      const quote = quoteFromTick(tick, nowMs);
      if (!quote) continue;
      this.quotes.set(token, quote);
      this.dirty.add(contract.underlying);
    }
  }

  applyOpenInterest(rows: FpOpenInterest[], nowMs: number): void {
    for (const row of rows) {
      const token = Number(row.Token);
      const contract = this.byToken.get(token);
      const value = Number(row.OpenInterest);
      if (!contract || !Number.isFinite(value) || value < 0) continue;
      this.openInterest.set(token, { value, receivedAt: nowMs });
      this.dirty.add(contract.underlying);
    }
  }

  private isFresh(q: LiveContractQuote | undefined, nowMs: number): q is LiveContractQuote {
    if (!q) return false;
    const ageMs = nowMs - Date.parse(q.asOf);
    return Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= 30_000;
  }

  takeSnapshots(spots: Map<string, QuoteRow>, nowMs: number): SnapshotRow[] {
    const ready = [...this.dirty];
    this.dirty.clear();
    const out: SnapshotRow[] = [];
    for (const underlying of ready) {
      const spot = spots.get(underlying);
      const spotAgeMs = spot ? nowMs - Date.parse(spot.asOf) : NaN;
      if (!spot || spot.source !== "5paisa" || !Number.isFinite(spotAgeMs) || spotAgeMs < 0 || spotAgeMs > 30_000) {
        this.dirty.add(underlying);
        continue;
      }
      const contracts = this.contracts.filter((c) => c.underlying === underlying);
      const options = contracts.filter((c) => c.kind === "option");
      const expiry = options[0]?.expiry;
      if (!expiry) continue;
      const listedOptionCount = options[0]?.listedOptionCount ?? options.length;
      const fullOptionUniverse = options.length === listedOptionCount;
      const optionQuotes = options.map((c) => ({ contract: c, quote: this.quotes.get(c.scrip.code) }));
      const liveQuotes = optionQuotes.flatMap(({ quote }) => this.isFresh(quote, nowMs) ? [quote] : []);
      const liveCount = liveQuotes.length;
      if (!liveCount) continue;
      const oldestQuoteAgeSec = Math.max(...liveQuotes.map((q) => (nowMs - Date.parse(q.asOf)) / 1000));
      const openInterestFor = (code: number) => {
        const oi = this.openInterest.get(code);
        return oi && nowMs - oi.receivedAt >= 0 && nowMs - oi.receivedAt <= 60_000 ? oi.value : null;
      };
      const oiAvailable = options.every((c) => openInterestFor(c.scrip.code) !== null);
      const oiAnalyticsAvailable = oiAvailable && fullOptionUniverse;
      const liveOptions = optionQuotes.flatMap(({ contract: c, quote }) => {
        if (c.strike === null || !c.optionType) return [];
        const fresh = this.isFresh(quote, nowMs) ? quote : null;
        return [{ strike: c.strike, type: c.optionType === "CE" ? "C" as const : "P" as const, oi: openInterestFor(c.scrip.code) ?? 0, doi: null, iv: null, ltp: fresh?.price ?? null, volume: fresh?.volume ?? 0 }];
      });
      const future = contracts.find((c) => c.kind === "future");
      const futureQuote = future ? this.quotes.get(future.scrip.code) : undefined;
      const futureOi = future ? openInterestFor(future.scrip.code) : null;
      const liveFuture = this.isFresh(futureQuote, nowMs) && future
        ? { expiry: future.expiry, ...futureQuote, openInterest: futureOi }
        : null;
      const dte = Math.max(0, Math.ceil((Date.parse(`${expiry}T00:00:00Z`) - Date.parse(`${istYmd(nowMs)}T00:00:00Z`)) / 86400_000));
      const chain = buildChainSnapshot({
        symbol: underlying,
        underlying,
        spot: spot.price,
        expiry,
        dte,
        tradeDate: istYmd(nowMs),
        legs: liveOptions,
        convention: "india",
        source: "5paisa",
        asOf: new Date(nowMs).toISOString(),
        lotSize: options[0]?.lotSize ?? null,
        prev: null,
        decimals: 2,
      });
      const snapshot: ChainSnapshot = {
        ...chain,
        pcr: oiAnalyticsAvailable ? chain.pcr : null,
        pcrVolume: null,
        maxPain: oiAnalyticsAvailable ? chain.maxPain : null,
        callWall: oiAnalyticsAvailable ? chain.callWall : null,
        putWall: oiAnalyticsAvailable ? chain.putWall : null,
        buildUp: null,
        futures: null,
        oiAvailable,
        quoteCoverage: { selected: options.length, listed: listedOptionCount, live: liveCount, oldestQuoteAgeSec },
        futuresMarket: liveFuture,
        notes: [
          ...chain.notes,
          !fullOptionUniverse
            ? `5paisa live quotes cover ${options.length} near-spot option contracts out of ${listedOptionCount} listed for the expiry; selected-contract OI is ${oiAvailable ? "complete" : "incomplete"}, and full-expiry PCR, max pain, and walls are withheld.`
            : oiAvailable
              ? "5paisa live contract quotes and open interest; Greeks are not yet available."
              : "5paisa live contract quotes; open interest coverage is incomplete, so OI analytics are withheld. Greeks are not yet available.",
        ],
      };
      out.push({ key: `deriv:${underlying}`, json: snapshot, asOf: snapshot.asOf, source: "5paisa" });
    }
    return out;
  }
}
