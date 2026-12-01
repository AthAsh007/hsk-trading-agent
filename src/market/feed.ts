import { EventEmitter } from "node:events";
import type { PoolReader } from "../chain/client";
import { poolPrice, virtualReserves } from "../chain/price";
import type { Market, MarketSnapshot, MarketView, PoolState } from "../types";
import { computeIndicators, RingBuffer } from "./indicators";
import { computeSignals } from "./signals";

/** Reference price from a centralized exchange's public ticker (Gate.io, no key needed). */
export async function fetchRefPrice(pair: string, fetchImpl: typeof fetch = fetch): Promise<number | undefined> {
  try {
    const r = await fetchImpl(`https://api.gateio.ws/api/v4/spot/tickers?currency_pair=${encodeURIComponent(pair)}`, {
      signal: AbortSignal.timeout(8_000),
    });
    if (!r.ok) return undefined;
    const j = (await r.json()) as { last?: string }[];
    const v = Number(j?.[0]?.last);
    return v > 0 ? v : undefined;
  } catch {
    return undefined;
  }
}

export function spreadBps(pool: number, ref?: number): number | undefined {
  return ref && ref > 0 && pool > 0 ? ((pool - ref) / ref) * 10_000 : undefined;
}

export function buildSnapshot(market: Market, state: PoolState, refPrice?: number, ts = Date.now()): MarketSnapshot {
  const price = poolPrice(state, market);
  return {
    marketId: market.id,
    ts,
    price,
    refPrice,
    spreadBps: spreadBps(price, refPrice),
    liquidityQuote: virtualReserves(state, market).quote,
  };
}

/**
 * Polls every market's pool (and reference price) on a timer and keeps a history per market.
 * Emits "update" with the market id after each successful read, and "feed-error" on failures.
 */
export class MarketFeed extends EventEmitter {
  private history = new Map<string, RingBuffer<MarketSnapshot>>();
  private states = new Map<string, PoolState>();
  private timer?: NodeJS.Timeout;
  private running = false;
  /** Time of the last successful price read (any market). The watchdog restarts the app if this goes stale. */
  lastUpdateTs = Date.now();

  constructor(
    readonly markets: Market[],
    readonly reader: PoolReader,
    readonly intervalSec: number,
    readonly capacity = 720,
  ) {
    super();
    for (const m of markets) this.history.set(m.id, new RingBuffer(capacity));
  }

  market(id: string): Market | undefined {
    return this.markets.find((m) => m.id === id);
  }

  poolState(id: string): PoolState | undefined {
    return this.states.get(id);
  }

  async pollOnce(): Promise<void> {
    for (const m of this.markets) {
      try {
        const [state, ref] = await Promise.all([this.reader.readPool(m), m.refPair ? fetchRefPrice(m.refPair) : Promise.resolve(undefined)]);
        this.states.set(m.id, state);
        const snap = buildSnapshot(m, state, ref);
        if (!(snap.price > 0)) throw new Error("pool price is zero");
        this.history.get(m.id)!.push(snap);
        this.lastUpdateTs = Date.now();
        this.emit("update", m.id);
      } catch (err) {
        this.emit("feed-error", m.id, err instanceof Error ? err.message : String(err));
      }
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      await this.pollOnce();
      this.timer = setTimeout(loop, this.intervalSec * 1000);
    };
    void loop();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
  }

  view(id: string): MarketView | undefined {
    const m = this.market(id);
    const buf = this.history.get(id);
    const snap = buf?.last();
    if (!m || !buf || !snap) return undefined;
    const snaps = buf.toArray();
    return { market: m, snapshot: snap, indicators: computeIndicators(snaps.map((s) => s.price)), signals: computeSignals(snaps, m.fee / 100) };
  }

  views(): MarketView[] {
    return this.markets.map((m) => this.view(m.id)).filter((v): v is MarketView => !!v);
  }

  series(id: string, n = 240): { ts: number; price: number }[] {
    return (this.history.get(id)?.toArray() ?? []).slice(-n).map((s) => ({ ts: s.ts, price: s.price }));
  }
}
