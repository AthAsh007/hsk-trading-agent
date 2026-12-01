// Rule-based analyst and risk officer. Used when there is no OpenRouter key, so the desk still runs.
import type { MarketView, PortfolioView, Proposal, RiskReview, Settings } from "../types";

export const WARMUP_SAMPLES = 21;

/** Spread past the pool fee plus this margin counts as an opportunity. */
export const SPREAD_MARGIN_BPS = 30;

export function rulesAnalyst(views: MarketView[], p: PortfolioView, s: Settings): Proposal {
  let best: (Proposal & { score: number }) | undefined;
  const consider = (x: Proposal & { score: number }) => {
    if (!best || x.score > best.score) best = x;
  };
  let warming = 0;

  for (const v of views) {
    const id = v.market.id;
    if (!s.targets.includes(id)) continue;
    const ind = v.indicators;
    const held = p.positions.find((x) => x.marketId === id);
    const feeBps = v.market.fee / 100;
    const spread = v.snapshot.spreadBps;

    // Gap vs the reference exchange, measured against its usual level (a steady discount is not an edge).
    const g = v.signals;
    if (g?.ready && g.expectedRepriceBps !== undefined && g.netEdgeBps !== undefined) {
      const reprice = g.expectedRepriceBps;
      const trend = g.refTrendPct ?? 0;
      const signals = [`expected reprice ${reprice.toFixed(0)} bps (gap ${g.gapBps?.toFixed(0)} vs usual ${g.usualGapBps?.toFixed(0)})`, `reference trend ${trend.toFixed(3)}%`];
      // Buy: cheaper than usual by more than the round trip, or by more than one fee with the reference rising.
      const gainBps = (held?.unrealizedPct ?? 0) * 100;
      const strong = g.netEdgeBps > SPREAD_MARGIN_BPS / 3;
      const assisted = reprice > feeBps && trend > 0.02;
      if ((strong || assisted) && !(held && gainBps >= 0) && (!held || held.value < s.maxPositionQuote)) {
        const edge = strong ? g.netEdgeBps : reprice - feeBps;
        const conf = Math.min(0.9, 0.5 + edge / 150 + (trend > 0 ? 0.05 : 0));
        consider({ action: "buy", marketId: id, sizeQuote: s.maxTradeQuote * Math.min(1, 0.4 + edge / 100), confidence: conf, reason: `pool is ${reprice.toFixed(0)} bps cheaper than its usual gap to Gate.io${assisted && !strong ? " and the reference is rising" : ""}; net of the ${g.roundTripCostBps} bps round trip that is ${g.netEdgeBps.toFixed(0)} bps`, source: "rules", score: 2 + edge / 100, thesis: { expectedEdgeBps: Math.round(edge), signals, exit: `sell when the gap is back to usual, or at the ${s.takeProfitPct}% take-profit / ${s.stopLossPct}% stop-loss` } });
      }
      // Sell what we hold once the pool has caught up: the gain covers the sell fee plus a margin.
      // Also sell when the pool is richer than usual. (Selling on a reference dip lost money in simulation:
      // it sold before the pool caught up.) The stop-loss covers a real reversal.
      const captured = gainBps >= feeBps + SPREAD_MARGIN_BPS / 3;
      if (held && (captured || reprice < -2 * feeBps - SPREAD_MARGIN_BPS)) {
        const why = captured ? `the pool caught up: +${gainBps.toFixed(0)} bps on the position, more than the ${feeBps} bps sell fee` : `pool is ${(-reprice).toFixed(0)} bps richer than its usual gap`;
        consider({ action: "sell", marketId: id, sizeQuote: Math.min(held.value, s.maxTradeQuote), confidence: 0.7, reason: `${why}; taking profit or cutting risk on the ${held.qty.toPrecision(4)} held`, source: "rules", score: 2.5, thesis: { signals } });
      }
    } else if (spread !== undefined && !g) {
      // No signal history (unit tests, or a feed without it): the old raw-spread rule.
      const edge = Math.abs(spread) - feeBps - SPREAD_MARGIN_BPS;
      if (spread < 0 && edge > 0) {
        consider({ action: "buy", marketId: id, sizeQuote: s.maxTradeQuote * Math.min(1, 0.5 + edge / 200), confidence: Math.min(0.95, 0.55 + edge / 300), reason: `pool is ${(-spread).toFixed(0)} bps below the reference price, past the ${feeBps} bps fee`, source: "rules", score: 2 + edge / 100 });
      }
      if (spread > 0 && edge > 0 && held) {
        consider({ action: "sell", marketId: id, sizeQuote: Math.min(held.value, s.maxTradeQuote), confidence: Math.min(0.95, 0.55 + edge / 300), reason: `pool is ${spread.toFixed(0)} bps above the reference price; taking it on our ${held.qty.toPrecision(4)} held`, source: "rules", score: 2 + edge / 100 });
      }
    }

    // A pool repriced in steps (few updates per sample) has meaningless EMA/RSI of its own: one step reads as
    // "overbought". There the gap rules above decide; pool-trend rules are for continuously traded pools.
    if (g && g.poolUpdates < ind.samples / 4) continue;
    if (ind.samples < WARMUP_SAMPLES || ind.emaFast === undefined || ind.emaSlow === undefined) {
      warming++;
      continue;
    }
    const gapPct = ((ind.emaFast - ind.emaSlow) / ind.emaSlow) * 100;
    const r = ind.rsi ?? 50;

    if (!held && gapPct > 0.05 && r < 68) {
      const conf = Math.min(0.85, 0.5 + gapPct / 2);
      consider({ action: "buy", marketId: id, sizeQuote: s.maxTradeQuote * conf, confidence: conf, reason: `fast EMA ${gapPct.toFixed(2)}% above slow, RSI ${r.toFixed(0)}: uptrend not yet overbought`, source: "rules", score: conf });
    }
    if (held && (gapPct < -0.05 || r > 75)) {
      const conf = r > 75 ? 0.7 : Math.min(0.85, 0.5 - gapPct / 2);
      consider({ action: "sell", marketId: id, sizeQuote: Math.min(held.value, s.maxTradeQuote), confidence: conf, reason: r > 75 ? `RSI ${r.toFixed(0)} is overbought, trimming` : `fast EMA ${(-gapPct).toFixed(2)}% under slow: trend turned down`, source: "rules", score: conf });
    }
  }

  if (best) {
    const { score: _score, ...proposal } = best;
    return proposal;
  }
  return {
    action: "hold",
    confidence: 0.5,
    reason: warming ? `warming up: need ${WARMUP_SAMPLES} price samples before trend signals` : "no spread or trend signal worth the fee",
    source: "rules",
  };
}

export function rulesRiskOfficer(prop: Proposal, views: MarketView[], p: PortfolioView, s: Settings): RiskReview {
  const size = prop.sizeQuote ?? 0;
  if (prop.action === "sell") return { verdict: "approve", sizeQuote: size, reason: "selling reduces risk", source: "rules" };
  if (prop.confidence < 0.4) return { verdict: "veto", reason: `confidence ${prop.confidence.toFixed(2)} is under 0.40`, source: "rules" };
  const v = views.find((x) => x.market.id === prop.marketId);
  const g = v?.signals;
  if (v && g?.ready && g.expectedRepriceBps !== undefined && g.expectedRepriceBps < v.market.fee / 100)
    return { verdict: "veto", reason: `expected reprice ${g.expectedRepriceBps.toFixed(0)} bps does not cover the ${v.market.fee / 100} bps pool fee`, source: "rules" };
  const held = p.positions.find((x) => x.marketId === prop.marketId);
  let allowed = Math.min(size, s.maxTradeQuote, Math.max(0, s.maxPositionQuote - (held?.value ?? 0)));
  const notes: string[] = [];
  if (allowed < size) notes.push(`capped to ${allowed.toFixed(2)} by trade and position limits`);
  const vol = v?.indicators.volatility;
  if (vol !== undefined && vol > 1.5) {
    allowed /= 2;
    notes.push(`volatility ${vol.toFixed(2)}% per sample is high, halving`);
  }
  const dayLoss = p.tradingDayPnl ?? p.dayPnl;
  if (dayLoss < 0 && Math.abs(dayLoss) > s.dailyLossLimitQuote * 0.5) {
    allowed /= 2;
    notes.push("already lost half the daily limit, halving");
  }
  if (!(allowed > 0)) return { verdict: "veto", reason: notes.join("; ") || "no room under the limits", source: "rules" };
  if (allowed < size - 1e-9) return { verdict: "shrink", sizeQuote: allowed, reason: notes.join("; "), source: "rules" };
  return { verdict: "approve", sizeQuote: size, reason: "inside limits, normal volatility", source: "rules" };
}
