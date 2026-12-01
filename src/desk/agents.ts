// The two model-driven desk agents. Each gets a compact JSON view and must answer in strict JSON.
import type { LlmClient, MarketView, PortfolioView, Proposal, RiskReview, Settings } from "../types";
import { parseProposal, parseReview } from "./schemas";

const r = (n: number | undefined, d = 6) => (n === undefined || !Number.isFinite(n) ? null : Number(n.toPrecision(d)));
const b = (n: number | undefined) => (n === undefined || !Number.isFinite(n) ? null : Math.round(n));

export function deskContext(views: MarketView[], p: PortfolioView, s: Settings, recent: string[]) {
  return {
    markets: views.map((v) => {
      const g = v.signals;
      return {
        id: v.market.id,
        pair: `${v.market.base.symbol}/${v.market.quote.symbol}`,
        tradable: s.targets.includes(v.market.id),
        poolPrice: r(v.snapshot.price),
        referencePrice: r(v.snapshot.refPrice),
        poolDepthQuote: r(v.snapshot.liquidityQuote, 4),
        poolFeeBps: v.market.fee / 100,
        // The numbers that matter for these pools (see the system prompt).
        gap: g && {
          ready: g.ready,
          samples: g.refSamples,
          nowBps: b(g.gapBps),
          usualBps: b(g.usualGapBps),
          stdevBps: r(g.gapStdBps, 3),
          zScore: r(g.gapZ, 3),
          expectedRepriceBps: b(g.expectedRepriceBps),
          roundTripCostBps: g.roundTripCostBps,
          netEdgeBps: b(g.netEdgeBps),
          refMoveSincePoolUpdateBps: b(g.refMoveSincePoolUpdateBps),
        },
        pool: { updatesInWindow: g?.poolUpdates ?? 0, lastUpdateSecAgo: g?.lastPoolUpdateAgoSec ?? null, samples: v.indicators.samples },
        reference: g && {
          trendPct: r(g.refTrendPct, 3),
          rsi: r(g.refRsi, 3),
          change5mPct: r(g.refChange5mPct, 3),
          change30mPct: r(g.refChange30mPct, 3),
          volatilityPctPerSample: r(g.refVolatilityPct, 3),
        },
      };
    }),
    portfolio: {
      currency: p.quoteSymbol,
      cash: r(p.cash),
      equity: r(p.equity),
      dayPnlBeforeFees: r(p.tradingDayPnl ?? p.dayPnl, 4),
      feesToday: r(p.feesDay, 4),
      positions: p.positions.map((x) => ({ id: x.marketId, qty: r(x.qty), avgCost: r(x.avgCost), value: r(x.value, 4), unrealizedPct: r(x.unrealizedPct, 3) })),
    },
    limits: {
      maxTradeQuote: s.maxTradeQuote,
      maxPositionQuote: s.maxPositionQuote,
      dailyLossLimitQuote: s.dailyLossLimitQuote,
      stopLossPct: s.stopLossPct,
      takeProfitPct: s.takeProfitPct,
      maxSlippageBps: s.maxSlippageBps,
      riskLevel: s.riskLevel,
    },
    recentDeskOutcomes: recent.slice(-5),
  };
}

const MARKET_NOTES = `How these markets work (read this first):
- Each pool is repriced in steps by a market maker that follows the reference exchange (Gate.io). Between steps the pool price is
  flat, so a flat pool, few pool updates, or zero pool volatility is NORMAL. It is not bad data and not a reason to hold.
- The pool usually sits below the reference by a steady amount (gap.usualBps). That steady discount is not an edge by itself.
- The edge is the gap moving away from usual. gap.expectedRepriceBps = usualBps - nowBps is how far the pool should move at its
  next update if the gap returns to usual. Positive means the pool is cheaper than usual (buy side); negative means richer (sell side).
- gap.netEdgeBps = expectedRepriceBps - roundTripCostBps (the pool fee is paid on the buy and again on the sell).
- gap.refMoveSincePoolUpdateBps: the reference has moved this much since the pool last updated; the pool tends to catch up.
- reference.* is the real market trend (EMA gap, RSI, 5 and 30 minute change). Use it to judge whether the move will continue.
- gap.ready=false means fewer than 12 reference samples: treat gap numbers as provisional and size small.`;

const ANALYST_SYSTEM = `You are the Analyst on a three-seat trading desk that trades spot on HSKSwap (a Uniswap V3 DEX on HSK Chain).
You propose at most one trade per round. A Risk Officer reviews you and code enforces hard limits after that.
${MARKET_NOTES}
How to decide:
1. For each tradable market, read gap.netEdgeBps, gap.zScore and the reference trend.
2. Buy when the pool is cheaper than usual (netEdgeBps > 0, or expectedRepriceBps above the pool fee with the reference trending up).
3. Sell a held position once the pool has caught up: its unrealizedPct covers the sell fee plus a margin (about poolFeeBps + 10 bps).
   Also sell when the pool is far richer than usual (expectedRepriceBps below -(roundTripCostBps + 10)). Do NOT sell just because
   the reference dipped: the pool has not moved yet, so selling only pays both fees. The stop-loss handles a real reversal.
   Do not add to a position that is already in profit.
4. Prefer the market with the largest edge. Size by conviction: about half of limits.maxTradeQuote for a modest edge, the full
   limit only for a strong, confirmed one. Never above limits.maxTradeQuote, and keep each position under limits.maxPositionQuote.
5. Hold when no market has an edge after costs. Say which number decided it.
Long only: you can sell only what the portfolio holds. sizeQuote is in the portfolio currency.
Reply with one JSON object only:
{"action":"buy"|"sell"|"hold","marketId":"<id or null>","sizeQuote":<number or null>,"confidence":<0..1>,
 "expectedEdgeBps":<number or null>,"signals":["<short signal with its number>", "..."],"exit":"<when you would sell, or null>",
 "reason":"<one or two plain sentences with the numbers you used>"}`;

const RISK_SYSTEM = `You are the Risk Officer on a three-seat trading desk on HSKSwap. The Analyst proposed a trade.
Your job is to challenge it with the numbers. Approve it, shrink it, or veto it. You can never increase its size.
${MARKET_NOTES}
You also get "check": the desk's own computed numbers for the proposed market. Compare the Analyst's claimed expectedEdgeBps with
check.netEdgeBps and check.expectedRepriceBps.
Veto when: the claimed edge is not supported by the check numbers; a buy has check.expectedRepriceBps below the pool fee; the reference
trend points hard against the trade; or the day is already losing. Shrink when the idea is sound but the edge is thin (netEdgeBps
under about 20) or gap.ready is false. Approve when the edge after costs is positive and the reference trend does not fight it.
Do NOT veto because the pool price is flat or has few updates: that is how these pools work.
Sells that reduce an existing position are usually fine. Hard limits are enforced in code after you, but do not rely on that.
Reply with one JSON object only:
{"verdict":"approve"|"shrink"|"veto","sizeQuote":<number, required for shrink>,"reason":"<one or two plain sentences, name the number that decided it>"}`;

export async function llmAnalyst(llm: LlmClient, model: string | undefined, ctx: ReturnType<typeof deskContext>, validMarkets: string[]): Promise<Proposal> {
  const raw = await llm.json(ANALYST_SYSTEM, JSON.stringify(ctx), model);
  return parseProposal(raw, validMarkets);
}

export async function llmRiskOfficer(llm: LlmClient, model: string | undefined, ctx: ReturnType<typeof deskContext>, proposal: Proposal): Promise<RiskReview> {
  const m = ctx.markets.find((x) => x.id === proposal.marketId);
  const check = m ? { market: m.id, ...m.gap, referenceTrendPct: m.reference?.trendPct ?? null, referenceChange5mPct: m.reference?.change5mPct ?? null } : null;
  const raw = await llm.json(
    RISK_SYSTEM,
    JSON.stringify({
      proposal: { action: proposal.action, marketId: proposal.marketId, sizeQuote: proposal.sizeQuote, confidence: proposal.confidence, reason: proposal.reason, ...proposal.thesis },
      check,
      ...ctx,
    }),
    model,
  );
  return parseReview(raw, proposal.sizeQuote ?? 0);
}
