import { test } from "node:test";
import assert from "node:assert/strict";
import { checkOrder, exitProposals, type RiskContext } from "../src/risk/engine";
import { clampSettings, presetSettings } from "../src/config";
import type { Ceilings, Order, PortfolioView, Settings } from "../src/types";

const ceilings: Ceilings = {
  maxTradeQuote: 100, maxPositionQuote: 300, maxTradesPerHour: 6, minCooldownSec: 60, minDecisionIntervalSec: 30,
  dailyLossLimitQuote: 50, maxStopLossPct: 10, maxSlippageBps: 100, minLiquidityQuote: 1000,
};
const NOW = 1_800_000_000_000;

function settings(patch: Partial<Settings> = {}): Settings {
  return { ...presetSettings("high", ceilings, ["HSK", "ETH"]), cooldownSec: 60, ...patch };
}
function portfolio(patch: Partial<PortfolioView> = {}): PortfolioView {
  return { quoteSymbol: "USDT", cash: 1000, positions: [], equity: 1000, realized: 0, unrealized: 0, dayStartEquity: 1000, dayPnl: 0, startEquity: 1000, totalPnl: 0, feesDay: 0, feesTotal: 0, tradingDayPnl: patch.dayPnl ?? 0, tradingPnl: patch.totalPnl ?? 0, ...patch };
}
function held(qty: number, avg: number, mark: number) {
  return { marketId: "HSK", qty, avgCost: avg, mark, value: qty * mark, unrealized: (mark - avg) * qty, unrealizedPct: ((mark - avg) / avg) * 100, avgPrice: avg, unrealizedBeforeFees: (mark - avg) * qty, unrealizedBeforeFeesPct: ((mark - avg) / avg) * 100 };
}
function ctx(patch: Partial<RiskContext> = {}): RiskContext {
  return {
    settings: settings(),
    portfolio: portfolio(),
    snapshot: { marketId: "HSK", ts: NOW - 1000, price: 0.08, refPrice: 0.08, spreadBps: 0, liquidityQuote: 500_000 },
    quote: { amountOut: 600, price: 0.0802, impactBps: 30, source: "pool-math" },
    recentTradeTs: [],
    now: NOW,
    maxPriceAgeMs: 60_000,
    ...patch,
  };
}
const buy = (amount = 50, patch: Partial<Order> = {}): Order => ({ id: "o", marketId: "HSK", side: "buy", amountIn: amount, notionalQuote: amount, reason: "t", origin: "rules", riskReducing: false, ...patch });
const sell = (qty: number, patch: Partial<Order> = {}): Order => ({ id: "o", marketId: "HSK", side: "sell", amountIn: qty, notionalQuote: qty * 0.08, reason: "t", origin: "rules", riskReducing: false, ...patch });

test("a normal order passes", () => {
  assert.equal(checkOrder(buy(), ctx()).ok, true);
});

const cases: [string, Order, Partial<RiskContext>][] = [
  ["kill_switch", buy(), { settings: settings({ killSwitch: true }) }],
  ["size", buy(0), {}],
  ["stale_price", buy(), { snapshot: { marketId: "HSK", ts: NOW - 120_000, price: 0.08, liquidityQuote: 500_000 } }],
  ["daily_loss", buy(), { portfolio: portfolio({ dayPnl: -50 }) }],
  ["paused", buy(), { settings: settings({ paused: true }) }],
  ["target", buy(10, { marketId: "BTC" }), {}],
  ["balance", buy(50), { portfolio: portfolio({ cash: 10 }) }],
  ["balance", sell(10_000), { portfolio: portfolio({ positions: [held(100, 0.08, 0.08)] }) }],
  ["max_trade", buy(150), {}],
  ["max_position", buy(80), { portfolio: portfolio({ positions: [held(3000, 0.08, 0.08)] }) }],
  ["trades_per_hour", buy(), { recentTradeTs: Array.from({ length: 6 }, (_, i) => NOW - 600_000 - i * 1000) }],
  ["cooldown", buy(), { lastTradeTs: NOW - 10_000 }],
  ["min_liquidity", buy(), { snapshot: { marketId: "HSK", ts: NOW, price: 0.08, liquidityQuote: 200 } }],
  ["price_sanity", buy(), { snapshot: { marketId: "HSK", ts: NOW, price: 0.1, refPrice: 0.08, spreadBps: 2500, liquidityQuote: 500_000 } }],
  ["slippage", buy(), { quote: { amountOut: 600, price: 0.09, impactBps: 250, source: "pool-math" } }],
  ["slippage", buy(), { quote: { amountOut: 0, price: 0, impactBps: 0, source: "pool-math" } }],
];
for (const [rule, order, c] of cases) {
  test(`rule ${rule} blocks an order that breaks it`, () => {
    const r = checkOrder(order, ctx(c));
    assert.equal(r.ok, false, r.reason);
    assert.equal(r.rule, rule);
  });
}

test("daily loss asks the desk to pause", () => {
  assert.ok(checkOrder(buy(), ctx({ portfolio: portfolio({ dayPnl: -60 }) })).pause);
});

test("exits still go through when paused or past the daily loss, but not under the kill switch", () => {
  const pf = portfolio({ positions: [held(1000, 0.1, 0.08)], dayPnl: -80 });
  const exit = sell(1000, { riskReducing: true });
  assert.equal(checkOrder(exit, ctx({ portfolio: pf, settings: settings({ paused: true }), lastTradeTs: NOW - 1000 })).ok, true);
  assert.equal(checkOrder(exit, ctx({ portfolio: pf, settings: settings({ killSwitch: true }) })).rule, "kill_switch");
});

test("exits still respect slippage", () => {
  const pf = portfolio({ positions: [held(1000, 0.1, 0.08)] });
  const r = checkOrder(sell(1000, { riskReducing: true }), ctx({ portfolio: pf, quote: { amountOut: 70, price: 0.07, impactBps: 900, source: "pool-math" } }));
  assert.equal(r.rule, "slippage");
});

test("the pool fee does not count as slippage", () => {
  const s = settings({ maxSlippageBps: 20 });
  const q = (impact: number) => ({ amountOut: 600, price: 0.08, impactBps: impact, feeBps: 30, source: "quoter" as const });
  assert.equal(checkOrder(buy(), ctx({ settings: s, quote: q(45) })).ok, true); // 15 bps impact + 30 fee
  assert.equal(checkOrder(buy(), ctx({ settings: s, quote: q(55) })).rule, "slippage"); // 25 bps impact
});

test("a buy cannot be marked risk-reducing to skip checks", () => {
  assert.equal(checkOrder(buy(500, { riskReducing: true }), ctx()).ok, false);
});

test("stop-loss and take-profit proposals", () => {
  const s = settings({ stopLossPct: 5, takeProfitPct: 8 });
  assert.equal(exitProposals(portfolio({ positions: [held(100, 0.1, 0.094)] }), s)[0]?.source, "stop-loss");
  assert.equal(exitProposals(portfolio({ positions: [held(100, 0.1, 0.109)] }), s)[0]?.source, "take-profit");
  assert.equal(exitProposals(portfolio({ positions: [held(100, 0.1, 0.1)] }), s).length, 0);
});

test("settings can never exceed the hard ceilings", () => {
  const s = clampSettings({ ...settings(), maxTradeQuote: 1e9, maxPositionQuote: 1e9, maxTradesPerHour: 999, cooldownSec: 1, decisionIntervalSec: 1, dailyLossLimitQuote: 1e9, stopLossPct: 90, maxSlippageBps: 9999, minLiquidityQuote: 0 }, ceilings);
  assert.equal(s.maxTradeQuote, 100);
  assert.equal(s.maxPositionQuote, 300);
  assert.equal(s.maxTradesPerHour, 6);
  assert.equal(s.cooldownSec, 60);
  assert.equal(s.decisionIntervalSec, 30);
  assert.equal(s.dailyLossLimitQuote, 50);
  assert.equal(s.stopLossPct, 10);
  assert.equal(s.maxSlippageBps, 100);
  assert.equal(s.minLiquidityQuote, 1000);
});

test("presets scale with the ceilings", () => {
  const low = presetSettings("low", ceilings, ["HSK"]);
  const high = presetSettings("high", ceilings, ["HSK"]);
  assert.ok(low.maxTradeQuote < high.maxTradeQuote);
  assert.ok(low.maxSlippageBps < high.maxSlippageBps);
  assert.equal(high.maxTradeQuote, 100);
});
