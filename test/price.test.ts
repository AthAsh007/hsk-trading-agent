import { test } from "node:test";
import assert from "node:assert/strict";
import { impactBps, minOutFrom, poolPrice, quoteFromPool, toUnits, fromUnits, virtualReserves } from "../src/chain/price";
import { ema, rsi, volatility, RingBuffer } from "../src/market/indicators";
import { spreadBps } from "../src/market/feed";
import type { Market, PoolState } from "../src/types";

const WHSK = "0xb210d2120d57b758ee163cffb43e73728c471cf1" as const;
const USDT = "0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029" as const;
const hsk: Market = { id: "HSK", base: { symbol: "WHSK", address: WHSK, decimals: 18 }, quote: { symbol: "USDT", address: USDT, decimals: 6 }, fee: 3000, pool: "0x4ff515761864e7838b0adb8b5b2b8b7a068905dc" };

/** Build sqrtPriceX96 for a human price (quote per base) with base as token0. */
function sqrtX96(priceHuman: number, d0: number, d1: number): bigint {
  const raw = priceHuman * 10 ** (d1 - d0);
  return BigInt(Math.round(Math.sqrt(raw) * 2 ** 96));
}
const close = (a: number, b: number, rel = 1e-6) => assert.ok(Math.abs(a - b) <= Math.abs(b) * rel, `${a} vs ${b}`);

test("price from sqrtPriceX96, base is token0, different decimals", () => {
  const st: PoolState = { sqrtPriceX96: sqrtX96(0.08, 18, 6), liquidity: 10n ** 18n, token0: WHSK, block: 1n };
  close(poolPrice(st, hsk), 0.08);
});

test("price from sqrtPriceX96, base is token1 (inverted)", () => {
  // token0 = USDT (6), token1 = WHSK (18). raw = WHSK per USDT raw.
  const basePerQuote = 1 / 0.08; // 12.5 HSK per USDT
  const st: PoolState = { sqrtPriceX96: sqrtX96(basePerQuote, 6, 18), liquidity: 10n ** 18n, token0: USDT, block: 1n };
  close(poolPrice(st, hsk), 0.08);
});

test("real mainnet sqrtPrice reads about 0.08 USDT per HSK", () => {
  // rawPrice 7.965e-14 observed on 2026-11-30 for the WHSK/USDT 0.3% pool.
  const s = Math.sqrt(7.965274301805676e-14) * 2 ** 96;
  const st: PoolState = { sqrtPriceX96: BigInt(Math.round(s)), liquidity: 1475813786831558685n, token0: WHSK, block: 1n };
  close(poolPrice(st, hsk), 0.07965, 1e-3);
  const r = virtualReserves(st, hsk);
  assert.ok(r.quote > 1000, `virtual USDT depth ${r.quote}`);
});

test("pool quote: small trade costs about the fee, bigger trade costs more", () => {
  const st: PoolState = { sqrtPriceX96: sqrtX96(0.08, 18, 6), liquidity: 10n ** 21n, token0: WHSK, block: 1n };
  const small = quoteFromPool(st, hsk, "buy", 1);
  const big = quoteFromPool(st, hsk, "buy", 10_000);
  assert.ok(small.impactBps > 29 && small.impactBps < 31, `small ${small.impactBps}`);
  assert.ok(big.impactBps > small.impactBps);
  const sell = quoteFromPool(st, hsk, "sell", 10);
  assert.ok(sell.amountOut < 0.8 && sell.amountOut > 0.79);
});

test("round trip loses money (fees and impact are real)", () => {
  const st: PoolState = { sqrtPriceX96: sqrtX96(0.08, 18, 6), liquidity: 10n ** 21n, token0: WHSK, block: 1n };
  const b = quoteFromPool(st, hsk, "buy", 100);
  const s = quoteFromPool(st, hsk, "sell", b.amountOut);
  assert.ok(s.amountOut < 100);
});

test("minOut is never zero and applies slippage", () => {
  assert.equal(minOutFrom(100, 50), 99.5);
  assert.throws(() => minOutFrom(0, 50));
});

test("impact is measured against mid", () => {
  close(impactBps("buy", 100, 101), 100);
  close(impactBps("sell", 100, 99), 100);
});

test("unit conversion truncates and round-trips", () => {
  assert.equal(toUnits(1.5, 6), 1_500_000n);
  assert.equal(toUnits(0.1234567, 6), 123_456n);
  assert.equal(toUnits(2, 18), 2n * 10n ** 18n);
  assert.equal(fromUnits(1_500_000n, 6), 1.5);
  assert.throws(() => toUnits(-1, 6));
});

test("spread vs reference", () => {
  close(spreadBps(101, 100)!, 100);
  assert.equal(spreadBps(1, undefined), undefined);
});

test("EMA, RSI, volatility", () => {
  const flat = Array(30).fill(10);
  assert.equal(ema(flat, 8), 10);
  assert.equal(rsi(flat), 50);
  const up = Array.from({ length: 30 }, (_, i) => 10 + i);
  assert.equal(rsi(up), 100);
  assert.ok(ema(up, 8)! > ema(up, 21)!);
  assert.equal(ema([1, 2], 8), undefined);
  assert.equal(volatility(flat), 0);
  assert.ok(volatility([10, 11, 10, 11, 10])! > 0);
});

test("ring buffer drops the oldest", () => {
  const b = new RingBuffer<number>(3);
  [1, 2, 3, 4].forEach((x) => b.push(x));
  assert.deepEqual(b.toArray(), [2, 3, 4]);
  assert.equal(b.last(), 4);
});
