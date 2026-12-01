// Signals for pools that are repriced in steps by a market maker, measured against a reference exchange.
//
// The testnet pools do not trade continuously: an operator moves them toward the real price every few
// minutes to hours, and in between the pool price is flat. So the pool's own EMA, RSI and volatility say
// little. What does move every poll is the reference price (Gate.io), and with it the gap between them.
//
// The core number is the expected reprice: how far the pool should move at its next update if the gap
// goes back to its usual size. A pool sitting further under the reference than usual is cheap.
import type { MarketSnapshot } from "../types";
import { ema, rsi, volatility } from "./indicators";

export interface Signals {
  /** Snapshots that had a reference price. Gap statistics need SIGNAL_WARMUP of them. */
  refSamples: number;
  ready: boolean;
  /** How many times the pool price changed inside the window, and how long ago the last change was. */
  poolUpdates: number;
  lastPoolUpdateAgoSec?: number;
  /** Gap now, its usual level (mean) and spread (stdev) over the window, in bps. Negative = pool cheaper. */
  gapBps?: number;
  usualGapBps?: number;
  gapStdBps?: number;
  /** (gap - usual) / stdev. Below -1: unusually cheap. Above +1: unusually rich. */
  gapZ?: number;
  /** Reference move since the pool last updated, in bps. The pool tends to catch up at its next update. */
  refMoveSincePoolUpdateBps?: number;
  /** Expected pool move at the next update if the gap returns to usual, in bps (usual - now). */
  expectedRepriceBps?: number;
  /** Buy now and sell later costs the pool fee twice. */
  roundTripCostBps: number;
  /** expectedReprice minus the round trip cost. Positive means a buy has an edge after fees. */
  netEdgeBps?: number;
  /** Reference trend: fast vs slow EMA gap in percent, RSI, and change over ~5 and ~30 minutes. */
  refTrendPct?: number;
  refRsi?: number;
  refChange5mPct?: number;
  refChange30mPct?: number;
  refVolatilityPct?: number;
}

export const SIGNAL_WARMUP = 12;

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const stdev = (xs: number[]) => {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
};
const pctChange = (now: number, then?: number) => (then && then > 0 ? ((now - then) / then) * 100 : undefined);

/** `snaps` oldest first. `feeBps` is the pool fee in bps (3000 ppm fee = 30 bps). */
export function computeSignals(snaps: MarketSnapshot[], feeBps: number, now = Date.now()): Signals {
  const roundTripCostBps = feeBps * 2;
  const withRef = snaps.filter((s) => s.refPrice && s.refPrice > 0 && s.spreadBps !== undefined);
  let poolUpdates = 0;
  let lastUpdateIdx = -1;
  for (let i = 1; i < snaps.length; i++) {
    if (snaps[i].price !== snaps[i - 1].price) {
      poolUpdates++;
      lastUpdateIdx = i;
    }
  }
  const out: Signals = {
    refSamples: withRef.length,
    ready: withRef.length >= SIGNAL_WARMUP,
    poolUpdates,
    lastPoolUpdateAgoSec: lastUpdateIdx >= 0 ? Math.round((now - snaps[lastUpdateIdx].ts) / 1000) : undefined,
    roundTripCostBps,
  };
  if (!withRef.length) return out;

  const gaps = withRef.map((s) => s.spreadBps!);
  const refs = withRef.map((s) => s.refPrice!);
  const last = withRef[withRef.length - 1];
  out.gapBps = last.spreadBps;

  // Reference move since the pool last changed (or since the window began, if it never changed).
  const anchor = lastUpdateIdx >= 0 ? snaps[lastUpdateIdx] : snaps[0];
  if (anchor.refPrice) out.refMoveSincePoolUpdateBps = (last.refPrice! / anchor.refPrice - 1) * 10_000;

  // Reference trend works from a few samples.
  const fast = ema(refs, 8);
  const slow = ema(refs, 21);
  if (fast !== undefined && slow !== undefined && slow > 0) out.refTrendPct = ((fast - slow) / slow) * 100;
  out.refRsi = rsi(refs, 14);
  out.refVolatilityPct = volatility(refs.slice(-60));
  const at = (sec: number) => withRef.find((s) => s.ts >= last.ts - sec * 1000)?.refPrice;
  out.refChange5mPct = pctChange(last.refPrice!, at(300));
  out.refChange30mPct = pctChange(last.refPrice!, at(1800));

  if (!out.ready) return out;
  const usual = mean(gaps);
  const sd = stdev(gaps);
  out.usualGapBps = usual;
  out.gapStdBps = sd;
  out.gapZ = sd > 0.5 ? (last.spreadBps! - usual) / sd : 0;
  out.expectedRepriceBps = usual - last.spreadBps!;
  out.netEdgeBps = out.expectedRepriceBps - roundTripCostBps;
  return out;
}
