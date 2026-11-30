import { useState, type CSSProperties } from "react";
import { ArrowLeft, BarChart3, CircleDot, ShieldAlert } from "lucide-react";
import { Link } from "react-router-dom";
import { LiveChart } from "../components/LiveChart";
import { intradayStats } from "../engine/intraday";
import { createDemoCandles, createDemoDepth, createDemoInstrument, createDemoProfile } from "../engine/demo";
import { fmtPrice } from "../engine/format";
import { useDocumentTitle } from "../components/hooks";
import "../styles/demo.css";

const bars = createDemoCandles();
const instrument = createDemoInstrument(bars[bars.length - 1]!.c);
const stats = intradayStats(bars);
const profile = createDemoProfile(bars);
const depth = createDemoDepth(instrument.price);

function metric(value: number | null, digits = 2): string {
  return value === null ? "—" : value.toLocaleString("en-IN", { maximumFractionDigits: digits });
}

function quantity(value: number): string {
  return value.toLocaleString("en-IN");
}

export default function DemoChart() {
  useDocumentTitle("Simulated chart preview · Tudumm");
  const [showEma, setShowEma] = useState(true);
  const [showVwap, setShowVwap] = useState(true);
  const [showProfile, setShowProfile] = useState(true);

  return (
    <main className="demo-page">
      <header className="demo-page__header">
        <Link to="/" className="demo-page__back">
          <ArrowLeft size={15} aria-hidden="true" /> Tudumm
        </Link>
        <span className="demo-page__badge"><CircleDot size={11} aria-hidden="true" /> SIMULATED · NOT LIVE</span>
      </header>

      <section className="demo-intro">
        <div>
          <p className="eyebrow"><BarChart3 size={14} aria-hidden="true" /> Market workstation / preview</p>
          <h1 className="serif">Indian cash intraday</h1>
          <p>Explore the chart, estimated volume profile, and depth-ladder layout. Every market value on this page is generated sample data.</p>
        </div>
        <div className="demo-session" aria-label="Demo session status">
          <span className="demo-session__dot" />
          <span className="mono">LOCAL SAMPLE</span>
          <span>15 min · 13 Nov 2026</span>
        </div>
      </section>

      <aside className="demo-disclosure" role="note" aria-label="Simulated data warning">
        <ShieldAlert size={16} aria-hidden="true" />
        <p><strong>SIMULATION ONLY.</strong> Candles, depth quantities, and bid/ask volume bars are illustrative—not sourced from an exchange or broker. Nothing here creates signals, ledger entries, or orders.</p>
      </aside>

      <section className="demo-workstation" aria-label="Simulated trading workstation">
        <div className="demo-chart-panel panel">
          <header className="demo-instrument__head">
            <div>
              <div className="demo-instrument__title">
                <h2 className="mono">NIFTY</h2>
                <span className="chip">NSE · INDEX</span>
                <span className="demo-page__badge demo-page__badge--small">SIM</span>
              </div>
              <p className="demo-instrument__sub">NIFTY 50 · generated 15-minute sample candles</p>
            </div>
            <div className="demo-instrument__price">
              <span className="eyebrow">Sample close</span>
              <strong className="mono">{fmtPrice(instrument, instrument.price)}</strong>
            </div>
          </header>

          <div className="demo-controls" role="group" aria-label="Chart overlays">
            <span className="demo-controls__label eyebrow">Overlays</span>
            <button type="button" className="fchip" aria-pressed={showEma} onClick={() => setShowEma((value) => !value)}>EMA 20 / 50</button>
            <button type="button" className="fchip" aria-pressed={showVwap} onClick={() => setShowVwap((value) => !value)}>Session VWAP</button>
            <button type="button" className="fchip" aria-pressed={showProfile} onClick={() => setShowProfile((value) => !value)}>Profile levels*</button>
          </div>

          <div className="demo-chart-layout">
            <div className="demo-chart-canvas">
              <LiveChart
                inst={instrument}
                bars={bars}
                line={false}
                tfSec={900}
                tickable={false}
                showEma={showEma}
                showVwap={showVwap}
                showProfile={showProfile}
                status="sit_out"
              />
            </div>
            <aside className={`demo-profile${showProfile ? "" : " demo-profile--hidden"}`} aria-label="Simulated volume profile">
              <div className="demo-profile__head">
                <span className="eyebrow">Price / sample volume</span>
                <span className="demo-profile__legend"><i /> Profile</span>
              </div>
              <div className="demo-profile__rows">
                {profile.rows.map((row) => (
                  <div className={`demo-profile__row${row.level ? ` demo-profile__row--${row.level}` : ""}`} key={row.price}>
                    <span className="mono">{metric(row.price, 0)}</span>
                    <i style={{ "--profile-width": `${row.width}%` } as CSSProperties} />
                  </div>
                ))}
              </div>
              <div className="demo-profile__levels mono">
                <span>VAH* {metric(profile.vah, 0)}</span>
                <span>POC* {metric(profile.poc, 0)}</span>
                <span>VAL* {metric(profile.val, 0)}</span>
              </div>
            </aside>
          </div>

          <div className="demo-metrics" aria-label="Sample chart metrics">
            <div><span>ATR (14)</span><strong className="mono">{metric(stats.atr)}</strong></div>
            <div><span>Relative volume</span><strong className="mono">{stats.relativeVolume === null ? "—" : `${metric(stats.relativeVolume)}×`}</strong></div>
            <div><span>Opening range high</span><strong className="mono">{metric(stats.openingRange?.high ?? null)}</strong></div>
            <div><span>Opening range low</span><strong className="mono">{metric(stats.openingRange?.low ?? null)}</strong></div>
          </div>
          <p className="demo-footnote">* POC / VAH / VAL are estimates from sample OHLCV uniformly distributed across each candle’s range—not exchange volume-at-price.</p>
        </div>

        <aside className="demo-rail">
          <section className="demo-depth panel" aria-labelledby="demo-depth-heading">
            <header className="demo-panel__head">
              <div>
                <p className="eyebrow">Illustrative order book</p>
                <h2 id="demo-depth-heading">Market depth <span className="demo-page__badge demo-page__badge--small">SIM</span></h2>
              </div>
              <span className="mono demo-depth__unit">QTY</span>
            </header>
            <div className="demo-depth__columns eyebrow" aria-hidden="true">
              <span>Bid qty</span><span>Price</span><span>Ask qty</span>
            </div>
            <ol className="demo-depth__rows" aria-label="Illustrative bid and ask levels">
              {depth.map((row) => (
                <li className={`demo-depth__row${row.reference ? " demo-depth__row--reference" : ""}`} key={row.price}>
                  <span className="demo-depth__bid mono">{row.bidQty ? quantity(row.bidQty) : "—"}</span>
                  <span className="demo-depth__price mono">{metric(row.price, 0)}</span>
                  <span className="demo-depth__ask mono">{row.askQty ? quantity(row.askQty) : "—"}</span>
                </li>
              ))}
            </ol>
            <div className="demo-vap">
              <div className="demo-vap__head">
                <span className="eyebrow">Sample volume at price</span>
                <span className="demo-vap__legend"><i className="is-bid" /> Bid / <i className="is-ask" /> Ask</span>
              </div>
              {depth.filter((row) => !row.reference).map((row) => {
                const total = row.bidVolume + row.askVolume || 1;
                return (
                  <div className="demo-vap__row" key={row.price}>
                    <span className="mono">{metric(row.price, 0)}</span>
                    <div className="demo-vap__track" aria-label={`${metric(row.price, 0)} sample bid ${quantity(row.bidVolume)}, ask ${quantity(row.askVolume)}`}>
                      <i className="is-bid" style={{ width: `${(row.bidVolume / total) * 100}%` }} />
                      <i className="is-ask" style={{ width: `${(row.askVolume / total) * 100}%` }} />
                    </div>
                  </div>
                );
              })}
            </div>
            <p className="demo-depth__note">Displayed quantities are fixed local examples. No broker or exchange depth feed is connected.</p>
          </section>

          <section className="demo-ticket panel" aria-labelledby="demo-ticket-heading">
            <header className="demo-panel__head">
              <div>
                <p className="eyebrow">Order ticket preview</p>
                <h2 id="demo-ticket-heading">SIM ticket</h2>
              </div>
              <span className="demo-ticket__lock mono">INERT</span>
            </header>
            <div className="demo-ticket__fields" aria-label="Disabled simulated order ticket" aria-describedby="demo-ticket-note">
              <label>Product<select disabled value="MIS" aria-label="Product" aria-describedby="demo-ticket-note"><option value="MIS">MIS · Intraday</option></select></label>
              <label>Quantity<input disabled value="1" readOnly aria-label="Quantity" aria-describedby="demo-ticket-note" /></label>
              <label>Order type<select disabled value="LIMIT" aria-label="Order type" aria-describedby="demo-ticket-note"><option>Limit</option></select></label>
              <label>Limit price<input disabled value={metric(instrument.price, 2)} readOnly aria-label="Limit price" aria-describedby="demo-ticket-note" /></label>
            </div>
            <div className="demo-ticket__actions">
              <button type="button" disabled aria-label="Buy action disabled in simulated preview" aria-describedby="demo-ticket-note">BUY</button>
              <button type="button" disabled aria-label="Sell action disabled in simulated preview" aria-describedby="demo-ticket-note">SELL</button>
            </div>
            <p className="demo-ticket__note" id="demo-ticket-note">Controls are disabled. This preview cannot submit orders, access a broker, or write to a paper ledger.</p>
          </section>
        </aside>
      </section>

      <p className="demo-warning">Interface preview only. Simulated values are not market data, investment advice, or evidence of strategy performance.</p>
    </main>
  );
}
