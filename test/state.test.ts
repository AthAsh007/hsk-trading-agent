import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Journal } from "../src/state/journal";
import { paperFill, Portfolio } from "../src/state/portfolio";
import { SettingsStore } from "../src/state/settings";
import { parseProposal, parseReview } from "../src/desk/schemas";
import { extractJson } from "../src/desk/llm";
import { parseCommand } from "../src/server/chat";
import type { Ceilings, Market } from "../src/types";

const tmp = () => mkdtempSync(join(tmpdir(), "hskdesk-"));
const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);

test("journal chains hashes and detects tampering", () => {
  const p = join(tmp(), "j.jsonl");
  const j = new Journal(p);
  j.append("init", { cash: 1000 });
  j.append("fill", { side: "buy", quoteQty: 50 });
  j.append("fill", { side: "sell", quoteQty: 55 });
  assert.equal(Journal.verifyFile(p).ok, true);
  const again = new Journal(p);
  assert.equal(again.length, 3);
  assert.equal(again.head, j.head);

  const lines = readFileSync(p, "utf8").split("\n");
  lines[1] = lines[1].replace('"quoteQty":50', '"quoteQty":5');
  writeFileSync(p, lines.join("\n"));
  const r = Journal.verifyFile(p);
  assert.equal(r.ok, false);
  assert.equal(r.line, 2);
  assert.throws(() => new Journal(p));
});

test("journal detects a deleted line", () => {
  const p = join(tmp(), "j.jsonl");
  const j = new Journal(p);
  for (let i = 0; i < 4; i++) j.append("x", { i });
  const lines = readFileSync(p, "utf8").split("\n");
  lines.splice(1, 1);
  writeFileSync(p, lines.join("\n"));
  assert.equal(Journal.verifyFile(p).ok, false);
});

test("portfolio: average cost, realized and unrealized P&L", () => {
  const pf = new Portfolio();
  pf.init({ cash: 1000, positions: [], quoteSymbol: "USDT" });
  pf.apply({ orderId: "1", marketId: "HSK", side: "buy", baseQty: 1000, quoteQty: 80, price: 0.08, feeQuote: 0.24, mode: "paper", ts: 1 });
  pf.apply({ orderId: "2", marketId: "HSK", side: "buy", baseQty: 1000, quoteQty: 100, price: 0.1, feeQuote: 0.3, mode: "paper", ts: 2 });
  close(pf.position("HSK")!.avgCost, 0.09);
  close(pf.cash, 820);
  pf.apply({ orderId: "3", marketId: "HSK", side: "sell", baseQty: 500, quoteQty: 55, price: 0.11, feeQuote: 0.1, mode: "paper", ts: 3 });
  close(pf.realized, 10); // 55 - 500 * 0.09
  const v = pf.view({ HSK: 0.12 });
  close(v.unrealized, 1500 * 0.03, 1e-9);
  close(v.equity, 875 + 1500 * 0.12);
  close(v.totalPnl, v.equity - 1000);
  pf.apply({ orderId: "4", marketId: "HSK", side: "sell", baseQty: 1500, quoteQty: 150, price: 0.1, feeQuote: 0.1, mode: "paper", ts: 4 });
  assert.equal(pf.position("HSK"), undefined);
  assert.equal(pf.tradesSince(3).length, 2);
});

test("portfolio day roll resets the day P&L base", () => {
  const pf = new Portfolio();
  pf.init({ cash: 100, positions: [], quoteSymbol: "USDT" });
  assert.equal(pf.rollDay({}, Date.UTC(2026, 11, 1, 1)), true);
  assert.equal(pf.rollDay({}, Date.UTC(2026, 11, 1, 23)), false);
  assert.equal(pf.rollDay({}, Date.UTC(2026, 11, 2, 0, 1)), true);
});

test("paper fill uses the quote", () => {
  const m: Market = { id: "HSK", base: { symbol: "WHSK", address: "0x0000000000000000000000000000000000000001", decimals: 18 }, quote: { symbol: "USDT", address: "0x0000000000000000000000000000000000000002", decimals: 6 }, fee: 3000, pool: "0x0000000000000000000000000000000000000003" };
  const f = paperFill("o", m, "buy", 100, { amountOut: 1240, price: 100 / 1240, impactBps: 30, source: "pool-math" });
  assert.equal(f.baseQty, 1240);
  assert.equal(f.quoteQty, 100);
  close(f.feeQuote, 0.3);
});

const ceilings: Ceilings = { maxTradeQuote: 100, maxPositionQuote: 300, maxTradesPerHour: 6, minCooldownSec: 60, minDecisionIntervalSec: 30, dailyLossLimitQuote: 50, maxStopLossPct: 10, maxSlippageBps: 100, minLiquidityQuote: 1000 };

test("settings: kill switch persists across restarts; chat cannot exceed ceilings", () => {
  const p = join(tmp(), "settings.json");
  const a = new SettingsStore(p, ceilings, ["HSK"], ["HSK", "ETH"]);
  a.update({ killSwitch: true });
  const r = a.update({ maxTradeQuote: 5000 });
  assert.equal(r.settings.maxTradeQuote, 100);
  assert.deepEqual(r.capped, ["maxTradeQuote"]);
  const b = new SettingsStore(p, ceilings, ["HSK"], ["HSK", "ETH"]);
  assert.equal(b.get().killSwitch, true);
  assert.equal(b.update({ maxTradeQuote: 20 }).settings.maxTradeQuote, 20);
});

test("settings: an unreadable file starts with the kill switch on", () => {
  const p = join(tmp(), "settings.json");
  writeFileSync(p, "{not json");
  assert.equal(new SettingsStore(p, ceilings, ["HSK"], ["HSK"]).get().killSwitch, true);
});

test("LLM analyst output: valid, invalid and out-of-bounds", () => {
  assert.equal(parseProposal({ action: "buy", marketId: "hsk", sizeQuote: 20, confidence: 0.7, reason: "x" }, ["HSK"]).action, "buy");
  assert.equal(parseProposal({ action: "buy", marketId: "HSK", sizeQuote: 20, confidence: 3, reason: "x" }, ["HSK"]).action, "hold");
  assert.equal(parseProposal({ action: "buy", marketId: "DOGE", sizeQuote: 20, confidence: 0.7, reason: "x" }, ["HSK"]).action, "hold");
  assert.equal(parseProposal({ action: "sell", marketId: "HSK", confidence: 0.7, reason: "x" }, ["HSK"]).action, "hold");
  assert.equal(parseProposal("buy everything", ["HSK"]).action, "hold");
});

test("LLM risk officer output: invalid means veto, never upsizes", () => {
  assert.equal(parseReview({ nope: 1 }, 50).verdict, "veto");
  const r = parseReview({ verdict: "shrink", sizeQuote: 500, reason: "x" }, 50);
  assert.equal(r.sizeQuote, 50);
  assert.equal(parseReview({ verdict: "approve", sizeQuote: 500, reason: "x" }, 50).sizeQuote, 50);
  assert.equal(parseReview({ verdict: "shrink", sizeQuote: 0, reason: "x" }, 50).verdict, "veto");
});

test("JSON extraction from model replies", () => {
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('Sure: {"a":2} done'), { a: 2 });
  assert.throws(() => extractJson("no json here"));
});

test("chat command parser (English and Korean)", () => {
  assert.deepEqual(parseCommand("size 40"), { command: "set", field: "size", value: 40 });
  assert.deepEqual(parseCommand("손절 3"), { command: "set", field: "stop_loss", value: 3 });
  assert.equal(parseCommand("risk low")?.level, "low");
  assert.equal(parseCommand("리스크 높음")?.level, "high");
  assert.deepEqual(parseCommand("assets hsk, eth")?.assets, ["HSK", "ETH"]);
  assert.equal(parseCommand("매수 HSK 20")?.command, "buy");
  assert.equal(parseCommand("/kill")?.command, "kill");
  assert.equal(parseCommand("what do you think about the market"), undefined);
});

test("open positions carry their entry fee separately: price-only unrealized is zero at the fill price", async () => {
  const { Portfolio } = await import("../src/state/portfolio");
  const p = new Portfolio();
  p.init({ cash: 1000, positions: [], quoteSymbol: "tUSDT" });
  // Spend 100 with a 0.3% fee at a pool price of 2: get 49.85 base.
  p.apply({ orderId: "a", marketId: "X", side: "buy", baseQty: 49.85, quoteQty: 100, price: 100 / 49.85, feeQuote: 0.3, mode: "paper", ts: 1 } as any);
  const pos = p.view({ X: 2 }).positions[0];
  assert.ok(Math.abs(pos.fees! - 0.3) < 1e-9);
  assert.ok(Math.abs(pos.avgPrice - 2) < 1e-9, `avg price ${pos.avgPrice}`);
  assert.ok(Math.abs(pos.unrealizedBeforeFees) < 1e-9);
  assert.ok(pos.unrealized < 0, "the net figure still includes the fee");
  // Sell half: half of the entry fee goes with it.
  p.apply({ orderId: "b", marketId: "X", side: "sell", baseQty: 24.925, quoteQty: 49.7, price: 2, feeQuote: 0.15, mode: "paper", ts: 2 } as any);
  assert.ok(Math.abs(p.view({ X: 2 }).positions[0].fees! - 0.15) < 1e-9);
});
