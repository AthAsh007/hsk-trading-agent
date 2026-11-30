import type { Indicators } from "../types";

/** Exponential moving average of the whole series; undefined until there are `period` points. */
export function ema(values: number[], period: number): number | undefined {
  if (values.length < period || period < 1) return undefined;
  const k = 2 / (period + 1);
  let e = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

/** Wilder's RSI. 100 when there were no losses, 50 for a flat series. */
export function rsi(values: number[], period = 14): number | undefined {
  if (values.length < period + 1) return undefined;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  gain /= period;
  loss /= period;
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
  }
  if (gain === 0 && loss === 0) return 50;
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

/** Standard deviation of log returns, in percent per sample. */
export function volatility(values: number[]): number | undefined {
  if (values.length < 3) return undefined;
  const r: number[] = [];
  for (let i = 1; i < values.length; i++) if (values[i - 1] > 0 && values[i] > 0) r.push(Math.log(values[i] / values[i - 1]));
  if (r.length < 2) return undefined;
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  const v = r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1);
  return Math.sqrt(v) * 100;
}

export function computeIndicators(prices: number[]): Indicators {
  const first = prices[0];
  const last = prices[prices.length - 1];
  return {
    emaFast: ema(prices, 8),
    emaSlow: ema(prices, 21),
    rsi: rsi(prices, 14),
    volatility: volatility(prices.slice(-60)),
    changePct: prices.length > 1 && first > 0 ? ((last - first) / first) * 100 : undefined,
    samples: prices.length,
  };
}

/** Fixed-size buffer that drops the oldest item. */
export class RingBuffer<T> {
  private items: T[] = [];
  constructor(readonly capacity: number) {}
  push(x: T): void {
    this.items.push(x);
    if (this.items.length > this.capacity) this.items.splice(0, this.items.length - this.capacity);
  }
  toArray(): T[] {
    return this.items.slice();
  }
  last(): T | undefined {
    return this.items[this.items.length - 1];
  }
  get size(): number {
    return this.items.length;
  }
}
