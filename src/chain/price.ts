// Uniswap V3 price math. Pure functions, no network, fully tested.
import type { Market, PoolState, Quote, Side } from "../types";

const Q96 = 2 ** 96;

export function baseIsToken0(state: Pick<PoolState, "token0">, market: Market): boolean {
  const t0 = state.token0.toLowerCase();
  if (t0 === market.base.address.toLowerCase()) return true;
  if (t0 === market.quote.address.toLowerCase()) return false;
  throw new Error(`pool ${market.pool} token0 ${state.token0} is neither ${market.base.symbol} nor ${market.quote.symbol}`);
}

/** Quote per 1 base, in human units, from sqrtPriceX96. */
export function poolPrice(state: Pick<PoolState, "sqrtPriceX96" | "token0">, market: Market): number {
  const s = Number(state.sqrtPriceX96) / Q96;
  const raw = s * s; // token1 raw units per token0 raw unit
  if (raw === 0) return 0;
  if (baseIsToken0(state, market)) return raw * 10 ** (market.base.decimals - market.quote.decimals);
  return 1 / (raw * 10 ** (market.quote.decimals - market.base.decimals));
}

/**
 * Virtual reserves at the current price, in human units. Inside the active tick a V3 pool
 * behaves like x*y=k with x = L / sqrtP and y = L * sqrtP.
 */
export function virtualReserves(state: PoolState, market: Market): { base: number; quote: number } {
  const s = Number(state.sqrtPriceX96) / Q96;
  const L = Number(state.liquidity);
  if (s === 0 || L === 0) return { base: 0, quote: 0 };
  const x0 = L / s; // token0 raw
  const y1 = L * s; // token1 raw
  if (baseIsToken0(state, market)) {
    return { base: x0 / 10 ** market.base.decimals, quote: y1 / 10 ** market.quote.decimals };
  }
  return { base: y1 / 10 ** market.base.decimals, quote: x0 / 10 ** market.quote.decimals };
}

/**
 * Exact-input quote from pool state. Buy: amountIn is quote, out is base. Sell: amountIn is base, out is quote.
 * Assumes the trade stays inside the active tick, so it can be optimistic for big trades. That is why every
 * swap also sets amountOutMinimum: the router reverts if the real fill is worse.
 */
export function quoteFromPool(state: PoolState, market: Market, side: Side, amountIn: number): Quote {
  const mid = poolPrice(state, market);
  const r = virtualReserves(state, market);
  const afterFee = amountIn * (1 - market.fee / 1_000_000);
  let amountOut: number;
  if (side === "buy") amountOut = r.quote + afterFee > 0 ? (r.base * afterFee) / (r.quote + afterFee) : 0;
  else amountOut = r.base + afterFee > 0 ? (r.quote * afterFee) / (r.base + afterFee) : 0;
  const price = side === "buy" ? (amountOut > 0 ? amountIn / amountOut : Infinity) : amountIn > 0 ? amountOut / amountIn : 0;
  return { amountOut, price, impactBps: impactBps(side, mid, price), feeBps: market.fee / 100, source: "pool-math" };
}

/** Cost of the trade versus the mid price, in basis points. Always >= 0 for a normal fill. */
export function impactBps(side: Side, mid: number, effective: number): number {
  if (!(mid > 0) || !Number.isFinite(effective)) return Infinity;
  return side === "buy" ? ((effective - mid) / mid) * 10_000 : ((mid - effective) / mid) * 10_000;
}

/** Smallest acceptable output given a quote and a slippage limit. Never zero for a positive quote. */
export function minOutFrom(amountOut: number, slippageBps: number): number {
  if (!(amountOut > 0)) throw new Error("cannot compute amountOutMinimum from an empty quote");
  const bps = Math.min(Math.max(slippageBps, 0), 5_000);
  return amountOut * (1 - bps / 10_000);
}

/** Human amount to integer token units, rounding down. */
export function toUnits(amount: number, decimals: number): bigint {
  if (!(amount >= 0) || !Number.isFinite(amount)) throw new Error(`bad amount ${amount}`);
  // Two extra digits, then cut (not round), so we never ask for more than we have.
  const [i, f = ""] = amount.toFixed(Math.min(decimals + 2, 20)).split(".");
  return BigInt(i + f.padEnd(decimals, "0").slice(0, decimals));
}

export function fromUnits(units: bigint, decimals: number): number {
  return Number(units) / 10 ** decimals;
}
