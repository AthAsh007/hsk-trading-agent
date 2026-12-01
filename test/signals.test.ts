import { test } from "node:test";
import assert from "node:assert/strict";
import { computeSignals, SIGNAL_WARMUP } from "../src/market/signals";
import { computeIndicators } from "../src/market/indicators";
import { rulesAnalyst } from "../src/desk/rules";
import { TESTNET_MARKETS } from "../src/config";

const snap = (ts: number, price: number, ref: number) => ({ marketId: "tWETH", ts, price, refPrice: ref, spreadBps: (price / ref - 1) * 1e4, liquidityQuote: 5e7 });

test("a steady discount is not an edge; a wider-than-usual one is", () => {
  const steady = Array.from({ length: 40 }, (_, i) => snap(i * 15_000, 982, 1000 + (i % 2) * 0.1));
  const g = computeSignals(steady, 30, 40 * 15_000);
  assert.ok(g.ready);
  assert.ok(Math.abs(g.expectedRepriceBps!) < 5, `steady gap reprice ${g.expectedRepriceBps}`);
  assert.ok(g.netEdgeBps! < 0);
  // The reference jumps 1% while the pool has not updated yet: the pool should catch up about 100 bps.
  const jump = [...steady, ...Array.from({ length: 4 }, (_, i) => snap((41 + i) * 15_000, 982, 1010))];
  const j = computeSignals(jump, 30, 45 * 15_000);
  assert.ok(j.expectedRepriceBps! > 70, `reprice ${j.expectedRepriceBps}`);
  assert.ok(j.netEdgeBps! > 10);
  assert.ok(j.refMoveSincePoolUpdateBps! > 90);
});

test("gap statistics wait for enough reference samples", () => {
  const few = Array.from({ length: SIGNAL_WARMUP - 1 }, (_, i) => snap(i * 15_000, 982, 1000));
  const g = computeSignals(few, 30);
  assert.equal(g.ready, false);
  assert.equal(g.expectedRepriceBps, undefined);
});

test("rules: buy when the pool lags a reference jump, then sell once the pool catches up", () => {
  const m = TESTNET_MARKETS[1];
  const s: any = { maxTradeQuote: 25, maxPositionQuote: 75, takeProfitPct: 5, stopLossPct: 5, targets: [m.id], dailyLossLimitQuote: 22 };
  const base = Array.from({ length: 40 }, (_, i) => snap(i * 15_000, 982, 1000));
  const lag = [...base, ...Array.from({ length: 4 }, (_, i) => snap((41 + i) * 15_000, 982, 1012))];
  const view = (snaps: any[]) => ({ market: m, snapshot: snaps.at(-1), indicators: computeIndicators(snaps.map((x) => x.price)), signals: computeSignals(snaps, 30, snaps.at(-1).ts) });
  const empty: any = { positions: [], dayPnl: 0, cash: 1e4 };
  const buy = rulesAnalyst([view(lag) as any], empty, s);
  assert.equal(buy.action, "buy");
  assert.ok(buy.thesis?.expectedEdgeBps! > 0);
  // Pool reprices up 1.2%: the position is in profit by more than the sell fee.
  const held: any = { positions: [{ marketId: m.id, qty: 0.025, value: 25.2, avgCost: 982, unrealizedPct: 0.9 }], dayPnl: 0, cash: 1e4 };
  const caught = [...lag, snap(46 * 15_000, 994, 1012)];
  const sell = rulesAnalyst([view(caught) as any], held, s);
  assert.equal(sell.action, "sell");
  assert.match(sell.reason, /caught up/);
});
