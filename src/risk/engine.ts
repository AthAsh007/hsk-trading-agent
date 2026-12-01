// Deterministic risk engine. Runs right before every order is signed, including orders from chat
// and from stop-loss exits. No model output can change these rules or skip them.
import type { MarketSnapshot, Order, PortfolioView, Proposal, Quote, RiskCheck, Settings } from "../types";

export interface RiskContext {
  settings: Settings;
  portfolio: PortfolioView;
  snapshot: MarketSnapshot;
  quote: Quote;
  /** Timestamps of fills in the last hour. */
  recentTradeTs: number[];
  lastTradeTs?: number;
  now: number;
  /** Oldest acceptable price snapshot, in ms. */
  maxPriceAgeMs: number;
}

/** Pool price this far from the reference price looks wrong (thin or manipulated pool). */
export const MAX_REF_DEVIATION_BPS = 1_000;

const ok = (reason = "all checks passed"): RiskCheck => ({ ok: true, reason });
const block = (rule: string, reason: string, pause?: string): RiskCheck => ({ ok: false, rule, reason, pause });

export function checkOrder(order: Order, c: RiskContext): RiskCheck {
  const s = c.settings;
  const held = c.portfolio.positions.find((p) => p.marketId === order.marketId);
  const exitOnly = order.riskReducing && order.side === "sell";

  // 1. Kill switch stops everything, exits included.
  if (s.killSwitch) return block("kill_switch", "kill switch is on");

  // 2. Basic sanity.
  if (!(order.amountIn > 0) || !(order.notionalQuote > 0)) return block("size", "order size must be positive");
  if (order.riskReducing && order.side !== "sell") return block("size", "only sells can be risk-reducing");

  // 3. Stale prices: never trade on old data.
  if (c.now - c.snapshot.ts > c.maxPriceAgeMs) return block("stale_price", `price is ${Math.round((c.now - c.snapshot.ts) / 1000)}s old`);

  // 4. Daily loss stop. Pauses the desk; exits still allowed.
  // Before fees: the stop is for losing trades. Fees are shown on their own and are bounded by trades per hour.
  const dayLoss = c.portfolio.tradingDayPnl ?? c.portfolio.dayPnl;
  if (dayLoss <= -s.dailyLossLimitQuote && !exitOnly) {
    return block("daily_loss", `day trading P&L ${dayLoss.toFixed(2)} (before fees) hit the ${s.dailyLossLimitQuote} loss limit`, "daily loss limit reached");
  }

  // 5. Paused desk: no new risk.
  if (s.paused && !exitOnly) return block("paused", `desk is paused${s.pauseReason ? ` (${s.pauseReason})` : ""}`);

  // 6. Target assets.
  if (!exitOnly && !s.targets.includes(order.marketId)) return block("target", `${order.marketId} is not in the target list`);

  // 7. Balances.
  if (order.side === "buy" && order.amountIn > c.portfolio.cash + 1e-9) return block("balance", `needs ${order.amountIn.toFixed(4)} but cash is ${c.portfolio.cash.toFixed(4)}`);
  if (order.side === "sell" && order.amountIn > (held?.qty ?? 0) + 1e-12) return block("balance", `sell of ${order.amountIn} is more than the ${held?.qty ?? 0} held`);

  // 8. Size per trade (exits may close a whole position in one go).
  if (!exitOnly && order.notionalQuote > s.maxTradeQuote + 1e-9) return block("max_trade", `${order.notionalQuote.toFixed(2)} is above the ${s.maxTradeQuote} per-trade limit`);

  // 9. Position cap.
  if (order.side === "buy") {
    const after = (held?.value ?? 0) + order.notionalQuote;
    if (after > s.maxPositionQuote + 1e-9) return block("max_position", `position would be ${after.toFixed(2)}, limit ${s.maxPositionQuote}`);
  }

  // 10. Frequency limits (exits exempt so a stop-loss is never stuck behind a cooldown).
  if (!exitOnly) {
    const hour = c.recentTradeTs.filter((t) => c.now - t < 3_600_000).length;
    if (hour >= s.maxTradesPerHour) return block("trades_per_hour", `${hour} trades in the last hour, limit ${s.maxTradesPerHour}`);
    if (c.lastTradeTs !== undefined && c.now - c.lastTradeTs < s.cooldownSec * 1000) {
      return block("cooldown", `last trade ${Math.round((c.now - c.lastTradeTs) / 1000)}s ago, cooldown ${s.cooldownSec}s`);
    }
  }

  // 11. Liquidity floor.
  if (!exitOnly && c.snapshot.liquidityQuote < s.minLiquidityQuote) {
    return block("min_liquidity", `pool depth ${c.snapshot.liquidityQuote.toFixed(0)} is below ${s.minLiquidityQuote}`);
  }

  // 12. Price sanity vs the reference exchange, for buys.
  if (order.side === "buy" && c.snapshot.spreadBps !== undefined && Math.abs(c.snapshot.spreadBps) > MAX_REF_DEVIATION_BPS) {
    return block("price_sanity", `pool is ${c.snapshot.spreadBps.toFixed(0)} bps from the reference price`);
  }

  // 13. Slippage: the fresh quote's cost vs mid must be inside the limit. Applies to exits too.
  if (!(c.quote.amountOut > 0)) return block("slippage", "quote returned nothing");
  // The pool fee is a known cost, not slippage. The limit covers price impact on top of it.
  const slip = c.quote.impactBps - (c.quote.feeBps ?? 0);
  if (slip > s.maxSlippageBps) return block("slippage", `expected price impact ${slip.toFixed(1)} bps (plus ${(c.quote.feeBps ?? 0).toFixed(0)} bps fee) is above the ${s.maxSlippageBps} bps limit`);

  return ok();
}

/** Stop-loss and take-profit exits for open positions. These skip the analyst but not the engine. */
export function exitProposals(p: PortfolioView, s: Settings): Proposal[] {
  const out: Proposal[] = [];
  for (const pos of p.positions) {
    if (pos.unrealizedPct <= -s.stopLossPct) {
      out.push({ action: "sell", marketId: pos.marketId, sizeQuote: pos.value, confidence: 1, reason: `stop-loss: ${pos.unrealizedPct.toFixed(2)}% vs -${s.stopLossPct}% limit`, source: "stop-loss" });
    } else if (pos.unrealizedPct >= s.takeProfitPct) {
      out.push({ action: "sell", marketId: pos.marketId, sizeQuote: pos.value, confidence: 1, reason: `take-profit: +${pos.unrealizedPct.toFixed(2)}% vs +${s.takeProfitPct}% target`, source: "take-profit" });
    }
  }
  return out;
}
