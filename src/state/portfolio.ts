import type { Fill, Market, PortfolioView, Position, Quote, Side } from "../types";

const DUST = 1e-12;

export interface InitData {
  cash: number;
  positions: Position[];
  quoteSymbol: string;
}

/**
 * Cash and positions in one quote currency, average-cost accounting.
 * Built only from journal entries ("init", "fill", "day_start"), so every number shown is traceable.
 */
export class Portfolio {
  cash = 0;
  realized = 0;
  startEquity = 0;
  dayStartEquity = 0;
  day = "";
  quoteSymbol = "USDT";
  positions = new Map<string, Position>();
  fills: Fill[] = [];

  init(d: InitData, marks: Record<string, number> = {}): void {
    this.cash = d.cash;
    this.quoteSymbol = d.quoteSymbol;
    this.positions = new Map(d.positions.filter((p) => p.qty > DUST).map((p) => [p.marketId, { ...p }]));
    this.realized = 0;
    this.fills = [];
    this.startEquity = this.equity(marks);
    this.dayStartEquity = this.startEquity;
  }

  apply(f: Fill): void {
    const p = this.positions.get(f.marketId) ?? { marketId: f.marketId, qty: 0, avgCost: 0 };
    if (f.side === "buy") {
      const qty = p.qty + f.baseQty;
      p.avgCost = qty > 0 ? (p.qty * p.avgCost + f.quoteQty) / qty : 0;
      p.qty = qty;
      this.cash -= f.quoteQty;
    } else {
      const sold = Math.min(f.baseQty, p.qty);
      this.realized += f.quoteQty - sold * p.avgCost;
      p.qty -= f.baseQty;
      this.cash += f.quoteQty;
    }
    if (p.qty > DUST) this.positions.set(f.marketId, p);
    else this.positions.delete(f.marketId);
    this.fills.push(f);
  }

  position(id: string): Position | undefined {
    return this.positions.get(id);
  }

  equity(marks: Record<string, number>): number {
    let v = this.cash;
    for (const p of this.positions.values()) v += p.qty * (marks[p.marketId] ?? p.avgCost);
    return v;
  }

  /** Call every tick. Returns true when a new UTC day started (caller journals it). */
  rollDay(marks: Record<string, number>, now = Date.now()): boolean {
    const d = new Date(now).toISOString().slice(0, 10);
    if (d === this.day) return false;
    this.day = d;
    this.dayStartEquity = this.equity(marks);
    return true;
  }

  view(marks: Record<string, number>): PortfolioView {
    const positions = [...this.positions.values()].map((p) => {
      const mark = marks[p.marketId] ?? p.avgCost;
      const value = p.qty * mark;
      const unrealized = (mark - p.avgCost) * p.qty;
      return { ...p, mark, value, unrealized, unrealizedPct: p.avgCost > 0 ? ((mark - p.avgCost) / p.avgCost) * 100 : 0 };
    });
    const unrealized = positions.reduce((a, p) => a + p.unrealized, 0);
    const equity = this.equity(marks);
    return {
      quoteSymbol: this.quoteSymbol,
      cash: this.cash,
      positions,
      equity,
      realized: this.realized,
      unrealized,
      dayStartEquity: this.dayStartEquity,
      dayPnl: equity - this.dayStartEquity,
      startEquity: this.startEquity,
      totalPnl: equity - this.startEquity,
    };
  }

  tradesSince(ts: number): Fill[] {
    return this.fills.filter((f) => f.ts >= ts);
  }

  lastTradeTs(): number | undefined {
    return this.fills[this.fills.length - 1]?.ts;
  }
}

/** Paper fill from a quote. The quote already includes the pool fee and price impact. */
export function paperFill(orderId: string, market: Market, side: Side, amountIn: number, q: Quote, ts = Date.now()): Fill {
  const feeRate = market.fee / 1_000_000;
  if (side === "buy") {
    return { orderId, marketId: market.id, side, baseQty: q.amountOut, quoteQty: amountIn, price: amountIn / q.amountOut, feeQuote: amountIn * feeRate, mode: "paper", ts };
  }
  return { orderId, marketId: market.id, side, baseQty: amountIn, quoteQty: q.amountOut, price: q.amountOut / amountIn, feeQuote: (q.amountOut * feeRate) / (1 - feeRate), mode: "paper", ts };
}
