// Shared interfaces. Every module imports from here so the pieces fit together.

export type Mode = "paper" | "testnet" | "mainnet";
export type Side = "buy" | "sell";
export type RiskLevel = "low" | "medium" | "high";

export interface Token {
  symbol: string;
  address: `0x${string}`;
  decimals: number;
}

/** One tradable pool. Base is what we buy and sell; quote is what we count money in. */
export interface Market {
  id: string; // e.g. "HSK"
  base: Token;
  quote: Token;
  fee: number; // Uniswap V3 fee tier, e.g. 3000 = 0.3%
  pool: `0x${string}`;
  /** Symbol on the reference exchange (Gate.io spot), e.g. "HSK_USDT". Optional. */
  refPair?: string;
}

/** Pool state read from chain. */
export interface PoolState {
  sqrtPriceX96: bigint;
  liquidity: bigint;
  token0: `0x${string}`;
  block: bigint;
}

export interface MarketSnapshot {
  marketId: string;
  ts: number;
  price: number; // quote per 1 base, from the pool
  refPrice?: number; // quote per 1 base on the reference exchange
  spreadBps?: number; // (pool - ref) / ref in basis points
  /** Pool depth near the current price, in quote units (virtual reserve on the quote side). */
  liquidityQuote: number;
}

export interface Indicators {
  emaFast?: number;
  emaSlow?: number;
  rsi?: number;
  volatility?: number; // realized, per-sample stdev of log returns, in percent
  changePct?: number; // over the buffer
  samples: number;
}

export interface MarketView {
  market: Market;
  snapshot: MarketSnapshot;
  indicators: Indicators;
  /** Gap and reference signals; see market/signals.ts. */
  signals?: import("./market/signals").Signals;
}

export interface Position {
  marketId: string;
  qty: number; // base units
  avgCost: number; // quote per base, including the pool fee paid to buy
  /** Pool fees paid to build what is still held (cut pro rata when part is sold). */
  fees?: number;
}

export interface PortfolioView {
  quoteSymbol: string;
  cash: number; // quote units
  positions: (Position & {
    mark: number;
    value: number;
    unrealized: number;
    unrealizedPct: number;
    /** Before fees: average price paid without the pool fee, and the gain or loss from price alone. */
    avgPrice: number;
    unrealizedBeforeFees: number;
    unrealizedBeforeFeesPct: number;
  })[];
  equity: number;
  realized: number;
  unrealized: number;
  dayStartEquity: number;
  dayPnl: number;
  startEquity: number;
  totalPnl: number;
  /** Pool fees paid, in quote units: today (UTC) and since the start. They are already inside dayPnl/totalPnl. */
  feesDay: number;
  feesTotal: number;
  /** Profit before fees: what the trading decisions made. The daily loss stop uses tradingDayPnl. */
  tradingDayPnl: number;
  tradingPnl: number;
}

/** Runtime settings the chat can change, always clamped to the hard ceilings. */
export interface Settings {
  maxTradeQuote: number;
  maxPositionQuote: number;
  maxTradesPerHour: number;
  cooldownSec: number;
  decisionIntervalSec: number;
  dailyLossLimitQuote: number;
  stopLossPct: number;
  takeProfitPct: number;
  maxSlippageBps: number;
  minLiquidityQuote: number;
  riskLevel: RiskLevel;
  targets: string[]; // market ids the desk may trade
  paused: boolean;
  pauseReason?: string;
  killSwitch: boolean;
}

/** Hard ceilings from .env. Nothing at runtime can raise these. */
export interface Ceilings {
  maxTradeQuote: number;
  maxPositionQuote: number;
  maxTradesPerHour: number;
  minCooldownSec: number;
  minDecisionIntervalSec: number;
  dailyLossLimitQuote: number;
  maxStopLossPct: number;
  maxSlippageBps: number;
  minLiquidityQuote: number;
}

// ---- Desk ----

export interface Proposal {
  action: "buy" | "sell" | "hold";
  marketId?: string;
  sizeQuote?: number; // for buys: quote to spend. For sells: quote value to sell.
  confidence: number; // 0..1
  reason: string;
  source: "llm" | "rules" | "stop-loss" | "take-profit" | "chat" | "visitor";
  model?: string; // which model answered, when source is "llm"
  /** The analyst's case for a trade: the edge it expects, the signals it used, and how it would get out. */
  thesis?: { expectedEdgeBps?: number; signals?: string[]; exit?: string };
}

export interface RiskReview {
  verdict: "approve" | "shrink" | "veto";
  sizeQuote?: number;
  reason: string;
  source: "llm" | "rules";
  model?: string;
}

export interface Order {
  id: string;
  marketId: string;
  side: Side;
  /** Buy: quote amount to spend. Sell: base amount to sell. */
  amountIn: number;
  /** Quote value of the order at the current price. */
  notionalQuote: number;
  reason: string;
  origin: Proposal["source"];
  riskReducing: boolean;
}

export interface Quote {
  amountOut: number;
  price: number; // effective quote per base
  impactBps: number; // total cost vs mid: pool fee plus price impact
  feeBps?: number; // the pool fee part of impactBps
  source: "quoter" | "pool-math";
}

export interface RiskCheck {
  ok: boolean;
  rule?: string;
  reason: string;
  /** When set, the engine asks the desk to pause (daily loss stop). */
  pause?: string;
}

export interface Fill {
  orderId: string;
  marketId: string;
  side: Side;
  baseQty: number;
  quoteQty: number;
  price: number;
  feeQuote: number;
  txHash?: string;
  mode: Mode;
  ts: number;
}

export type DeskEvent =
  | { type: "proposal"; round: number; proposal: Proposal }
  | { type: "review"; round: number; review: RiskReview }
  | { type: "blocked"; round: number; check: RiskCheck; order?: Order }
  | { type: "order"; round: number; order: Order; quote: Quote; minOut: number }
  | { type: "fill"; round: number; fill: Fill }
  | { type: "error"; round: number; message: string }
  | { type: "note"; round: number; message: string };

export interface LlmClient {
  enabled: boolean;
  label?: string;
  lastModel?: string;
  json(system: string, user: string, model?: string): Promise<unknown>;
}
