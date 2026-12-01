import { z } from "zod";
import type { Proposal, RiskReview } from "../types";
import { findMarketId } from "../market/ids";

export const AnalystOutput = z.object({
  action: z.enum(["buy", "sell", "hold"]),
  marketId: z.string().optional().nullable(),
  sizeQuote: z.number().nonnegative().finite().optional().nullable(),
  confidence: z.number().min(0).max(1),
  reason: z.string().min(1).max(600),
  expectedEdgeBps: z.number().finite().optional().nullable(),
  signals: z.array(z.string().max(160)).max(6).optional().nullable(),
  exit: z.string().max(300).optional().nullable(),
});

export const RiskOfficerOutput = z.object({
  verdict: z.enum(["approve", "shrink", "veto"]),
  sizeQuote: z.number().nonnegative().finite().optional().nullable(),
  reason: z.string().min(1).max(600),
});

/** Invalid or out-of-bounds analyst output becomes "hold". */
export function parseProposal(raw: unknown, validMarkets: string[]): Proposal {
  const r = AnalystOutput.safeParse(raw);
  if (!r.success) return { action: "hold", confidence: 0, reason: `analyst output was invalid, holding (${r.error.issues[0]?.message ?? "schema"})`, source: "llm" };
  const o = r.data;
  if (o.action === "hold") return { action: "hold", confidence: o.confidence, reason: o.reason, source: "llm" };
  const id = findMarketId(o.marketId, validMarkets);
  if (!id) return { action: "hold", confidence: 0, reason: `analyst picked unknown market "${o.marketId}", holding`, source: "llm" };
  if (!o.sizeQuote || o.sizeQuote <= 0) return { action: "hold", confidence: 0, reason: "analyst gave no size, holding", source: "llm" };
  const thesis = { expectedEdgeBps: o.expectedEdgeBps ?? undefined, signals: o.signals?.length ? o.signals : undefined, exit: o.exit ?? undefined };
  const hasThesis = thesis.expectedEdgeBps !== undefined || thesis.signals || thesis.exit;
  return { action: o.action, marketId: id, sizeQuote: o.sizeQuote, confidence: o.confidence, reason: o.reason, source: "llm", ...(hasThesis ? { thesis } : {}) };
}

/** Invalid risk officer output becomes a veto. The officer can never approve more than was proposed. */
export function parseReview(raw: unknown, proposedSize: number): RiskReview {
  const r = RiskOfficerOutput.safeParse(raw);
  if (!r.success) return { verdict: "veto", reason: "risk officer output was invalid, vetoing", source: "llm" };
  const o = r.data;
  if (o.verdict === "veto") return { verdict: "veto", reason: o.reason, source: "llm" };
  if (o.verdict === "approve") return { verdict: "approve", sizeQuote: proposedSize, reason: o.reason, source: "llm" };
  const size = Math.min(o.sizeQuote ?? 0, proposedSize);
  if (!(size > 0)) return { verdict: "veto", reason: `shrink to zero: ${o.reason}`, source: "llm" };
  return { verdict: "shrink", sizeQuote: size, reason: o.reason, source: "llm" };
}

export const ChatIntent = z.object({
  command: z.enum(["status", "positions", "pnl", "trades", "why", "set", "risk", "targets", "pause", "resume", "kill", "unkill", "buy", "sell", "run", "help", "chat"]),
  field: z.enum(["size", "position", "frequency", "cooldown", "trades_per_hour", "stop_loss", "take_profit", "slippage", "daily_loss"]).optional().nullable(),
  value: z.union([z.number(), z.string()]).optional().nullable(),
  level: z.enum(["low", "medium", "high"]).optional().nullable(),
  assets: z.array(z.string()).optional().nullable(),
  reply: z.string().optional().nullable(),
});
export type ChatIntent = z.infer<typeof ChatIntent>;
