// The desk: runs rounds of analyst -> risk officer -> risk engine -> executor, and journals every step.
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { GAS_RESERVE_HSK, type PoolReader, type Trader } from "../chain/client";
import { minOutFrom } from "../chain/price";
import type { Config } from "../config";
import type { MarketFeed } from "../market/feed";
import { checkOrder, exitProposals } from "../risk/engine";
import type { Journal } from "../state/journal";
import { paperFill, type BalanceSync, type InitData, Portfolio } from "../state/portfolio";
import type { SettingsStore } from "../state/settings";
import type { DeskEvent, Fill, LlmClient, Order, PortfolioView, Proposal, RiskReview } from "../types";
import { deskContext, llmAnalyst, llmRiskOfficer } from "./agents";
import { rulesAnalyst, rulesRiskOfficer } from "./rules";

export interface DeskDeps {
  config: Config;
  feed: MarketFeed;
  reader: PoolReader; // quotes in paper mode
  trader?: Trader; // testnet / mainnet only
  journal: Journal;
  settings: SettingsStore;
  llm: LlmClient;
  now?: () => number;
}

/** Pause reason set by the daily loss rule; only this kind of pause lifts by itself at the next UTC day. */
export const DAILY_LOSS_PAUSE = "daily loss limit reached";
export const VISITOR_COOLDOWN_MS = 3 * 60_000;
/** A drop in WHSK cash up to this size (HSK) between two wallet checks is treated as gas; anything larger is a withdrawal. */
export const GAS_DRIFT_MAX = 0.005;

const shortErr = (err: unknown) => String((err as Error)?.message ?? err).slice(0, 120);

export type Seat = "analyst" | "officer" | "engine" | "executor";

/** Desk events kept in memory (the journal keeps all of them). */
const EVENTS_KEPT = 20_000;

export class Desk extends EventEmitter {
  readonly portfolio = new Portfolio();
  private round = 0;
  private lock: Promise<unknown> = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private running = false;
  private outcomes: string[] = [];
  readonly events: (DeskEvent & { ts: number })[] = [];
  /** Live seat status for the dashboard avatars. Not journaled: it is a view of what is running right now. */
  readonly seats: Record<Seat, { state: "idle" | "thinking"; since: number }> = {
    analyst: { state: "idle", since: 0 },
    officer: { state: "idle", since: 0 },
    engine: { state: "idle", since: 0 },
    executor: { state: "idle", since: 0 },
  };
  private seat(seat: Seat, state: "idle" | "thinking"): void {
    this.seats[seat] = { state, since: this.now() };
    this.emit("status", { seat, state, ts: this.now() });
  }
  /** Equity samples for the chart, with fees paid so far, so the chart can show value before fees. */
  readonly equityHistory: { ts: number; equity: number; fees: number }[] = [];
  lastDecision?: { proposal: Proposal; review?: RiskReview; outcome: string; ts: number };

  constructor(readonly d: DeskDeps) {
    super();
  }

  private now(): number {
    return this.d.now ? this.d.now() : Date.now();
  }

  marks(): Record<string, number> {
    const m: Record<string, number> = {};
    for (const v of this.d.feed.views()) m[v.market.id] = v.snapshot.price;
    return m;
  }

  view(): PortfolioView {
    return this.portfolio.view(this.marks());
  }

  /** Rebuild the portfolio from the journal, or write the opening balances if the journal is new. */
  async restore(): Promise<void> {
    const j = this.d.journal;
    // Every past round (proposals, reviews, blocks, orders, fills, notes) comes back after a restart,
    // and round numbers carry on from the last one instead of starting at 1 again.
    for (const e of j.entries("desk")) {
      const ev = { ...(e.data as DeskEvent), ts: e.ts };
      this.events.push(ev);
      if (typeof ev.round === "number" && ev.round > this.round) this.round = ev.round;
    }
    if (this.events.length > EVENTS_KEPT) this.events.splice(0, this.events.length - EVENTS_KEPT);
    const init = j.entries("init")[0];
    if (init) {
      const data = init.data as InitData & { mode: string };
      if (data.mode !== this.d.config.mode) throw new Error(`journal was written in ${data.mode} mode; this run is ${this.d.config.mode}. Use another DATA_DIR.`);
      this.portfolio.init(data);
      this.portfolio.startEquity = (init.data as { startEquity?: number }).startEquity ?? this.portfolio.startEquity;
      for (const e of j.entries()) {
        if (e.type === "fill") this.portfolio.apply(e.data as Fill);
        if (e.type === "day_start") {
          const dd = e.data as { day: string; equity: number };
          this.portfolio.day = dd.day;
          this.portfolio.dayStartEquity = dd.equity;
        }
        if (e.type === "balance_sync") this.portfolio.sync(e.data as BalanceSync);
      }
      // Money may have moved while the desk was offline (a deposit before a redeploy, for example).
      await this.reconcile().catch((err) => this.emitEvent({ type: "error", round: this.round, message: `wallet check failed: ${shortErr(err)}` }));
      return;
    }
    const quote = this.d.config.markets[0].quote;
    let data: InitData;
    if (!this.d.trader) {
      data = { cash: this.d.config.paperStartQuote, positions: [], quoteSymbol: quote.symbol };
    } else {
      // Live modes: start from what the wallet really holds, valued at the current pool price.
      const h = await this.walletHoldings();
      const marks = this.marks();
      const positions = this.d.config.markets.filter((m) => h.qty[m.id] > 0 && marks[m.id]).map((m) => ({ marketId: m.id, qty: h.qty[m.id], avgCost: marks[m.id] }));
      data = { cash: h.cash, positions, quoteSymbol: quote.symbol };
    }
    this.portfolio.init(data, this.marks());
    j.append("init", { ...data, mode: this.d.config.mode, startEquity: this.portfolio.startEquity, wallet: this.d.trader?.address });
  }

  /** What the wallet really holds: quote cash and each base token. */
  private async walletHoldings(): Promise<{ cash: number; qty: Record<string, number> }> {
    const t = this.d.trader!;
    const quote = this.d.config.markets[0].quote;
    let cash = await t.tokenBalance(quote.address, quote.decimals);
    // If the quote token is WHSK, native HSK above the gas reserve also counts: the executor wraps it on demand.
    if (this.quoteIsWhsk()) cash += Math.max(0, (await t.nativeBalance()) - GAS_RESERVE_HSK);
    const qty: Record<string, number> = {};
    for (const m of this.d.config.markets) qty[m.id] = await t.tokenBalance(m.base.address, m.base.decimals);
    return { cash, qty };
  }

  private quoteIsWhsk(): boolean {
    return !!this.d.trader && this.d.config.markets[0].quote.address.toLowerCase() === this.d.trader.network.whsk.toLowerCase();
  }

  /**
   * Live modes: compare the journal with the wallet and journal any difference, so the books always match the chain.
   * Money in is a deposit and money out is a withdrawal: neither counts as profit or loss.
   * A small drop in WHSK cash is gas, which is a real trading cost and does count.
   * Runs inside the trade lock, so a swap is never half-counted.
   */
  async reconcile(): Promise<BalanceSync[]> {
    if (!this.d.trader) return [];
    const h = await this.walletHoldings();
    const marks = this.marks();
    const pf = this.portfolio;
    const moved = (delta: number, ref: number) => Math.abs(delta) > Math.max(1e-9, Math.abs(ref) * 1e-6);
    const syncs: BalanceSync[] = [];

    const dq = h.cash - pf.cash;
    if (moved(dq, pf.cash)) {
      const gas = dq < 0 && this.quoteIsWhsk() && -dq <= GAS_DRIFT_MAX;
      syncs.push({ kind: gas ? "gas" : dq > 0 ? "deposit" : "withdrawal", quote: dq, base: {}, value: dq });
    }
    for (const m of this.d.config.markets) {
      const price = marks[m.id];
      if (!price) continue; // value unknown until the first price arrives; checked again next time
      const have = pf.position(m.id)?.qty ?? 0;
      const d = (h.qty[m.id] ?? 0) - have;
      if (moved(d, have)) syncs.push({ kind: d > 0 ? "deposit" : "withdrawal", quote: 0, base: { [m.id]: { qty: d, price } }, value: d * price });
    }

    const cur = pf.quoteSymbol;
    for (const s of syncs) {
      pf.sync(s);
      this.d.journal.append("balance_sync", s);
      if (s.kind === "gas") continue; // journaled; too frequent to announce
      const what = s.quote ? `${Math.abs(s.quote).toPrecision(4)} ${cur}` : Object.entries(s.base).map(([id, b]) => `${Math.abs(b.qty).toPrecision(4)} ${id}`).join(", ");
      this.emitEvent({
        type: "note",
        round: this.round,
        message: `${s.kind === "deposit" ? "Deposit" : "Withdrawal"} of ${what} found in the wallet. Equity is adjusted; profit and loss are not affected.`,
      });
    }
    return syncs;
  }

  private emitEvent(e: DeskEvent): void {
    const ev = { ...e, ts: this.now() };
    this.events.push(ev);
    if (this.events.length > EVENTS_KEPT) this.events.splice(0, this.events.length - EVENTS_KEPT);
    this.d.journal.append("desk", e);
    this.emit("event", ev);
  }

  /** Serialize everything that can trade, so a chat order never races a desk round. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    // Stop-loss / take-profit checks on every price update (no model involved).
    this.d.feed.on("update", () => void this.exclusive(() => this.checkExits()).catch(() => undefined));
    const loop = async () => {
      if (!this.running) return;
      await this.exclusive(() => this.runRound()).catch((err) => this.emitEvent({ type: "error", round: this.round, message: String(err?.message ?? err) }));
      this.timer = setTimeout(loop, this.d.settings.get().decisionIntervalSec * 1000);
    };
    this.timer = setTimeout(loop, Math.min(10_000, this.d.settings.get().decisionIntervalSec * 1000));
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
  }

  private rollDay(): void {
    const marks = this.marks();
    if (this.portfolio.rollDay(marks, this.now())) {
      this.d.journal.append("day_start", { day: this.portfolio.day, equity: this.portfolio.dayStartEquity });
      // A pause from the daily loss limit lifts by itself on the new day. Owner pauses and the kill switch do not.
      const s = this.d.settings.get();
      if (s.paused && !s.killSwitch && s.pauseReason === DAILY_LOSS_PAUSE) {
        this.d.settings.update({ paused: false, pauseReason: undefined });
        this.d.journal.append("settings", { paused: false, by: "new-day", reason: "daily loss pause lifted" });
        this.emitEvent({ type: "note", round: this.round, message: "new UTC day: daily loss pause lifted" });
        this.emit("settings");
      }
    }
  }

  /** Wallet gas and balances, refreshed about once a minute in live modes. */
  wallet?: { address: string; native: number; ts: number; low: boolean };
  private lastWalletCheck = 0;
  private async refreshWallet(): Promise<void> {
    const t = this.d.trader;
    if (!t || this.now() - this.lastWalletCheck < 60_000) return;
    this.lastWalletCheck = this.now();
    try {
      const native = await t.nativeBalance();
      this.wallet = { address: t.address, native, ts: this.now(), low: native < GAS_RESERVE_HSK + 0.005 };
      await this.reconcile();
    } catch {
      // keep the last known value; the next check tries again
    }
  }

  async checkExits(): Promise<void> {
    this.rollDay();
    await this.refreshWallet();
    const t = this.now();
    const last = this.equityHistory[this.equityHistory.length - 1];
    if (!last || t - last.ts >= 10_000) {
      const v = this.view();
      this.equityHistory.push({ ts: t, equity: v.equity, fees: v.feesTotal });
      if (this.equityHistory.length > 2_000) this.equityHistory.shift();
    }
    const s = this.d.settings.get();
    for (const p of exitProposals(this.view(), s)) {
      const round = ++this.round;
      this.emitEvent({ type: "proposal", round, proposal: p });
      await this.execute(p, round, true);
    }
  }

  /** One full desk round. Public so tests and the "run now" chat command can call it. */
  async runRound(): Promise<void> {
    this.rollDay();
    const s = this.d.settings.get();
    const round = ++this.round;
    const views = this.d.feed.views();
    if (!views.length) {
      this.emitEvent({ type: "note", round, message: "no market data yet" });
      return;
    }
    if (s.killSwitch || s.paused) {
      this.emitEvent({ type: "note", round, message: s.killSwitch ? "kill switch on: desk idle" : `paused${s.pauseReason ? ` (${s.pauseReason})` : ""}: desk idle` });
      return;
    }
    const pv = this.view();
    const ctx = deskContext(views, pv, s, this.outcomes);
    const llm = this.d.llm;

    let proposal: Proposal;
    if (llm.enabled) {
      try {
        this.seat("analyst", "thinking");
        proposal = { ...(await llmAnalyst(llm, undefined, ctx, s.targets).finally(() => this.seat("analyst", "idle"))), model: llm.lastModel };
      } catch (err) {
        // Every model failed (no capacity, no credits, timeout): the rule-based analyst takes this round.
        const r = rulesAnalyst(views, pv, s);
        proposal = { ...r, reason: `${r.reason} (models unavailable: ${shortErr(err)})` };
      }
    } else proposal = rulesAnalyst(views, pv, s);
    this.emitEvent({ type: "proposal", round, proposal });

    if (proposal.action === "hold") {
      this.remember({ proposal, outcome: "hold" }, round);
      return;
    }
    await this.review(proposal, round);
  }

  /**
   * Risk officer, then executor. Used by desk rounds and by chat orders.
   * For an owner order the officer is advisory: its view is shown, but a human decided, so a veto does not stop it.
   * The risk engine (hard limits in code) still runs inside execute() either way.
   */
  private async review(proposal: Proposal, round: number, advisory = false): Promise<string> {
    const s = this.d.settings.get();
    const views = this.d.feed.views();
    const pv = this.view();
    let review: RiskReview;
    if (this.d.llm.enabled) {
      try {
        this.seat("officer", "thinking");
        review = { ...(await llmRiskOfficer(this.d.llm, this.d.config.riskModel, deskContext(views, pv, s, this.outcomes), proposal).finally(() => this.seat("officer", "idle"))), model: this.d.llm.lastModel };
      } catch (err) {
        const r = rulesRiskOfficer(proposal, views, pv, s);
        review = { ...r, reason: `${r.reason} (models unavailable: ${shortErr(err)})` };
      }
    } else review = rulesRiskOfficer(proposal, views, pv, s);
    this.emitEvent({ type: "review", round, review });
    if (review.verdict === "veto" && advisory) {
      this.emitEvent({ type: "note", round, message: "Owner order: going ahead despite the risk officer's veto. The risk engine's hard limits still apply." });
      return this.execute(proposal, round, false, { ...review, verdict: "approve", sizeQuote: proposal.sizeQuote });
    }
    if (review.verdict === "veto") {
      this.remember({ proposal, review, outcome: `vetoed: ${review.reason}` }, round);
      return `vetoed: ${review.reason}`;
    }
    const sized: Proposal = { ...proposal, sizeQuote: Math.min(proposal.sizeQuote ?? 0, review.sizeQuote ?? proposal.sizeQuote ?? 0) };
    const outcome = await this.execute(sized, round, false, review);
    return outcome;
  }

  private lastVisitorTs = 0;

  /**
   * A trade suggested by a public visitor. Smaller (half the per-trade limit), one per VISITOR_COOLDOWN_MS
   * across all visitors, and it still needs the risk officer and every risk rule to pass.
   */
  visitorSuggestion(side: "buy" | "sell", marketId: string, sizeQuote: number): Promise<string> {
    return this.exclusive(async () => {
      const wait = this.lastVisitorTs + VISITOR_COOLDOWN_MS - this.now();
      if (wait > 0) return `The desk takes one visitor suggestion every ${VISITOR_COOLDOWN_MS / 60_000} minutes. Try again in ${Math.ceil(wait / 1000)} s.`;
      this.lastVisitorTs = this.now();
      const cap = this.d.settings.get().maxTradeQuote * 0.5;
      const size = Math.min(sizeQuote, cap);
      const round = ++this.round;
      const proposal: Proposal = { action: side, marketId, sizeQuote: size, confidence: 0.5, reason: `suggested by a visitor: ${side} ${size} ${this.portfolio.quoteSymbol} of ${marketId}${size < sizeQuote ? ` (cut from ${sizeQuote} to the visitor cap)` : ""}`, source: "visitor" };
      this.emitEvent({ type: "proposal", round, proposal });
      return this.review(proposal, round);
    });
  }

  /** Chat orders go through the risk officer and the risk engine like any other. */
  chatOrder(side: "buy" | "sell", marketId: string, sizeQuote: number): Promise<string> {
    return this.exclusive(async () => {
      const round = ++this.round;
      const proposal: Proposal = { action: side, marketId, sizeQuote, confidence: 1, reason: `requested in chat: ${side} ${sizeQuote} ${this.portfolio.quoteSymbol} of ${marketId}`, source: "chat" };
      this.emitEvent({ type: "proposal", round, proposal });
      return this.review(proposal, round, true);
    });
  }

  runNow(): Promise<void> {
    return this.exclusive(() => this.runRound());
  }

  /** Executor: deterministic code, no model. Builds the order, gets a fresh quote, runs the risk engine, trades. */
  private async execute(p: Proposal, round: number, riskReducing: boolean, review?: RiskReview): Promise<string> {
    if (p.action === "hold") return "nothing to do";
    this.seat("engine", "thinking");
    try {
      return await this.executeInner(p, round, riskReducing, review);
    } finally {
      this.seat("engine", "idle");
      this.seat("executor", "idle");
    }
  }

  private async executeInner(p: Proposal, round: number, riskReducing: boolean, review?: RiskReview): Promise<string> {
    const market = this.d.feed.market(p.marketId ?? "");
    const view = market && this.d.feed.view(market.id);
    if (!market || !view || p.action === "hold") return "nothing to do";
    const s = this.d.settings.get();
    const pv = this.view();
    const price = view.snapshot.price;
    const held = this.portfolio.position(market.id);
    const side = p.action;
    const amountIn = side === "buy" ? p.sizeQuote ?? 0 : Math.min(held?.qty ?? 0, (p.sizeQuote ?? 0) / price);
    const order: Order = {
      id: `${this.now().toString(36)}-${randomBytes(3).toString("hex")}`,
      marketId: market.id,
      side,
      amountIn,
      notionalQuote: side === "buy" ? amountIn : amountIn * price,
      reason: p.reason,
      origin: p.source,
      riskReducing: riskReducing || (side === "sell" && p.source !== "chat" && p.source !== "visitor"),
    };

    // Out of gas: say so plainly (with where to send testnet HSK) instead of sending a doomed transaction.
    if (this.d.trader && this.wallet?.low) {
      const msg = `wallet ${this.d.trader.address} is low on HSK for gas (${this.wallet.native.toFixed(4)}). Send testnet HSK from https://faucet.hsk.xyz`;
      this.emitEvent({ type: "blocked", round, check: { ok: false, rule: "gas", reason: msg }, order });
      this.remember({ proposal: p, review, outcome: `blocked by gas: ${msg}` }, round);
      return `blocked by gas: ${msg}`;
    }

    const reader = this.d.trader?.reader ?? this.d.reader;
    let quote;
    try {
      quote = await reader.quote(market, side, amountIn, this.d.feed.poolState(market.id));
    } catch (err) {
      const msg = `quote failed: ${(err as Error).message}`;
      this.emitEvent({ type: "error", round, message: msg });
      return msg;
    }

    const check = checkOrder(order, {
      settings: s,
      portfolio: pv,
      snapshot: view.snapshot,
      quote,
      recentTradeTs: this.portfolio.tradesSince(this.now() - 3_600_000).map((f) => f.ts),
      lastTradeTs: this.portfolio.lastTradeTs(),
      now: this.now(),
      maxPriceAgeMs: this.d.config.pollIntervalSec * 3_000 + 15_000,
    });
    if (!check.ok) {
      this.emitEvent({ type: "blocked", round, check, order });
      if (check.pause) {
        this.d.settings.update({ paused: true, pauseReason: check.pause });
        this.d.journal.append("settings", { paused: true, pauseReason: check.pause, by: "risk-engine" });
        this.emit("settings");
      }
      this.remember({ proposal: p, review, outcome: `blocked by ${check.rule}: ${check.reason}` }, round);
      return `blocked by ${check.rule}: ${check.reason}`;
    }

    const minOut = minOutFrom(quote.amountOut, s.maxSlippageBps);
    this.seat("engine", "idle");
    this.seat("executor", "thinking");
    this.emitEvent({ type: "order", round, order, quote, minOut });

    let fill: Fill;
    try {
      if (!this.d.trader) {
        fill = paperFill(order.id, market, side, amountIn, quote, this.now());
      } else {
        const res = await this.d.trader.swapExactIn(market, side, amountIn, minOut);
        const [baseQty, quoteQty] = side === "buy" ? [res.amountOut, res.amountIn] : [res.amountIn, res.amountOut];
        fill = { orderId: order.id, marketId: market.id, side, baseQty, quoteQty, price: quoteQty / baseQty, feeQuote: quoteQty * (market.fee / 1_000_000), txHash: res.txHash, mode: this.d.config.mode, ts: this.now() };
      }
    } catch (err) {
      // Failed swaps are journaled and not retried; the next round starts fresh.
      const msg = `swap failed: ${(err as Error).message.split("\n")[0]}`;
      this.emitEvent({ type: "error", round, message: msg });
      this.remember({ proposal: p, review, outcome: msg }, round);
      return msg;
    }

    this.portfolio.apply(fill);
    this.d.journal.append("fill", fill);
    this.emitEvent({ type: "fill", round, fill });
    const outcome = `filled: ${side} ${fill.baseQty.toPrecision(5)} ${market.base.symbol} at ${fill.price.toPrecision(6)}${fill.txHash ? ` (tx ${fill.txHash})` : ""}`;
    this.remember({ proposal: p, review, outcome }, round);
    return outcome;
  }

  private remember(x: { proposal: Proposal; review?: RiskReview; outcome: string }, round: number): void {
    this.lastDecision = { ...x, ts: this.now() };
    const p = x.proposal;
    this.outcomes.push(`round ${round}: ${p.action}${p.marketId ? ` ${p.marketId}` : ""}${p.sizeQuote ? ` ${p.sizeQuote.toFixed(2)}` : ""} -> ${x.outcome}`);
    if (this.outcomes.length > 20) this.outcomes.shift();
  }
}
