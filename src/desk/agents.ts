// The two model-driven desk agents. Each gets a compact JSON view and must answer in strict JSON.
import type { LlmClient, MarketView, PortfolioView, Proposal, RiskReview, Settings } from "../types";
import { parseProposal, parseReview } from "./schemas";

const r = (n: number | undefined, d = 6) => (n === undefined || !Number.isFinite(n) ? null : Number(n.toPrecision(d)));

export function deskContext(views: MarketView[], p: PortfolioView, s: Settings, recent: string[]) {
  return {
    markets: views.map((v) => ({
      id: v.market.id,
      pair: `${v.market.base.symbol}/${v.market.quote.symbol}`,
      poolFeeBps: v.market.fee / 100,
      price: r(v.snapshot.price),
      referencePrice: r(v.snapshot.refPrice),
      spreadVsReferenceBps: r(v.snapshot.spreadBps, 4),
      poolDepthQuote: r(v.snapshot.liquidityQuote, 4),
      emaFast: r(v.indicators.emaFast),
      emaSlow: r(v.indicators.emaSlow),
      rsi: r(v.indicators.rsi, 3),
      volatilityPctPerSample: r(v.indicators.volatility, 3),
      changePct: r(v.indicators.changePct, 3),
      samples: v.indicators.samples,
      tradable: s.targets.includes(v.market.id),
    })),
    portfolio: {
      currency: p.quoteSymbol,
      cash: r(p.cash),
      equity: r(p.equity),
      dayPnl: r(p.dayPnl, 4),
      positions: p.positions.map((x) => ({ id: x.marketId, qty: r(x.qty), avgCost: r(x.avgCost), value: r(x.value, 4), unrealizedPct: r(x.unrealizedPct, 3) })),
    },
    limits: {
      maxTradeQuote: s.maxTradeQuote,
      maxPositionQuote: s.maxPositionQuote,
      dailyLossLimitQuote: s.dailyLossLimitQuote,
      stopLossPct: s.stopLossPct,
      maxSlippageBps: s.maxSlippageBps,
      riskLevel: s.riskLevel,
    },
    recentDeskOutcomes: recent.slice(-5),
  };
}

const ANALYST_SYSTEM = `You are the Analyst on a three-seat trading desk that trades spot on HSKSwap (a Uniswap V3 DEX on HSK Chain).
You propose at most one trade per round. You cannot trade; a Risk Officer reviews you and code enforces hard limits after that.
Look for: pool price below the reference exchange by more than the pool fee (buy), pool above reference while we hold (sell),
trend from fast vs slow EMA, RSI extremes, and whether volatility makes a trade not worth the fee.
Definitions: spreadVsReferenceBps is how far the pool price is from the reference exchange; a negative value means the pool is cheaper.
It is the opportunity, not a cost. limits.maxSlippageBps applies only to the price impact of our own order (on top of poolFeeBps),
which code measures from a fresh quote, so a large spread does not break the slippage limit. A flat price history (volatility 0)
means the pool is quiet, not that the data is wrong. A persistent spread can also mean the pool's token trades at a discount
(a bridged or wrapped asset), so weigh how long it has lasted.
Only trade markets marked tradable. Long only: you can sell only what the portfolio holds. Holding is a fine answer.
sizeQuote is in the portfolio currency and must not exceed limits.maxTradeQuote.
Reply with one JSON object only:
{"action":"buy"|"sell"|"hold","marketId":"<id or null>","sizeQuote":<number or null>,"confidence":<0..1>,"reason":"<one or two plain sentences with the numbers you used>"}`;

const RISK_SYSTEM = `You are the Risk Officer on a three-seat trading desk on HSKSwap. The Analyst proposed a trade.
Your job is to challenge it. Approve it, shrink it, or veto it. You can never increase its size.
Veto when the reasoning does not match the numbers, the edge is smaller than fees plus likely slippage, the market is warming up
(few samples), volatility is high relative to the edge, or the day is already losing. Shrink when the idea is fine but the size is aggressive.
spreadVsReferenceBps is the opportunity (pool vs reference exchange), not slippage; maxSlippageBps covers only our order's price impact.
Sells that reduce an existing position are usually fine. Hard limits are also enforced in code after you, but do not rely on that.
Reply with one JSON object only:
{"verdict":"approve"|"shrink"|"veto","sizeQuote":<number, required for shrink>,"reason":"<one or two plain sentences, name the specific risk>"}`;

export async function llmAnalyst(llm: LlmClient, model: string | undefined, ctx: ReturnType<typeof deskContext>, validMarkets: string[]): Promise<Proposal> {
  const raw = await llm.json(ANALYST_SYSTEM, JSON.stringify(ctx), model);
  return parseProposal(raw, validMarkets);
}

export async function llmRiskOfficer(llm: LlmClient, model: string | undefined, ctx: ReturnType<typeof deskContext>, proposal: Proposal): Promise<RiskReview> {
  const raw = await llm.json(RISK_SYSTEM, JSON.stringify({ proposal: { action: proposal.action, marketId: proposal.marketId, sizeQuote: proposal.sizeQuote, confidence: proposal.confidence, reason: proposal.reason }, ...ctx }), model);
  return parseReview(raw, proposal.sizeQuote ?? 0);
}
