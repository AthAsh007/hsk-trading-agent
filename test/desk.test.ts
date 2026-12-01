import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { Desk } from "../src/desk/desk";
import { quoteFromPool } from "../src/chain/price";
import { MarketFeed } from "../src/market/feed";
import { Journal } from "../src/state/journal";
import { SettingsStore } from "../src/state/settings";
import { handleChat } from "../src/server/chat";
import type { LlmClient, Market, PoolState, Side } from "../src/types";

const noLlm: LlmClient = { enabled: false, json: async () => ({}) };

function setup(llm: LlmClient = noLlm) {
  const dir = mkdtempSync(join(tmpdir(), "hskdesk-"));
  const config = loadConfig({ MODE: "paper", DATA_DIR: dir, HARD_MIN_LIQUIDITY_QUOTE: "100" });
  // A fake pool for HSK at 0.08 USDT with deep liquidity; other markets are left without data.
  const hsk = config.markets.find((m) => m.id === "HSK")!;
  const state: PoolState = { sqrtPriceX96: BigInt(Math.round(Math.sqrt(0.08 * 1e-12) * 2 ** 96)), liquidity: 10n ** 21n, token0: hsk.base.address, block: 1n };
  const reader = {
    readPool: async (m: Market) => {
      if (m.id !== "HSK") throw new Error("no data");
      return state;
    },
    quote: async (m: Market, side: Side, amountIn: number) => quoteFromPool(state, m, side, amountIn),
  } as any;
  const feed = new MarketFeed(config.markets.map((m) => ({ ...m, refPair: undefined })), reader, 15);
  const journal = new Journal(join(dir, "journal.jsonl"));
  const settings = new SettingsStore(join(dir, "settings.json"), config.ceilings, config.defaultTargets, config.markets.map((m) => m.id));
  const desk = new Desk({ config, feed, reader, journal, settings, llm });
  return { config, feed, journal, settings, desk, dir, reader };
}

test("paper: chat buy goes through officer + engine, fills, journals, and P&L is consistent", async () => {
  const { feed, journal, desk, settings } = setup();
  await feed.pollOnce();
  await desk.restore();
  const out = await desk.chatOrder("buy", "HSK", 20);
  assert.match(out, /^filled/);
  const pv = desk.view();
  assert.equal(pv.positions.length, 1);
  assert.ok(pv.cash < 1000 && pv.cash > 979);
  assert.ok(pv.totalPnl < 0 && pv.totalPnl > -0.2, `round-trip cost only: ${pv.totalPnl}`);
  assert.equal(journal.entries("fill").length, 1);
  assert.equal(Journal.verifyFile(journal.path).ok, true);

  // Cooldown now blocks a second buy.
  const second = await desk.chatOrder("buy", "HSK", 20);
  assert.match(second, /cooldown/);

  // Kill switch blocks everything.
  settings.update({ killSwitch: true });
  const third = await desk.chatOrder("sell", "HSK", 5);
  assert.match(third, /kill_switch/);
});

test("paper: state is rebuilt from the journal after a restart", async () => {
  const a = setup();
  await a.feed.pollOnce();
  await a.desk.restore();
  await a.desk.chatOrder("buy", "HSK", 30);
  const before = a.desk.view();

  const b = new Desk({ config: a.config, feed: a.feed, reader: a.reader, journal: new Journal(a.journal.path), settings: a.settings, llm: noLlm });
  await b.restore();
  const after = b.view();
  assert.equal(after.cash, before.cash);
  assert.equal(after.positions[0].qty, before.positions[0].qty);
  assert.equal(after.startEquity, before.startEquity);
});

test("chat cannot raise a limit above the ceiling", async () => {
  const { desk, settings, journal } = setup();
  const reply = await handleChat("size 100000", { desk, settings, journal, llm: noLlm, model: undefined, marketIds: ["HSK", "ETH", "BTC"] });
  assert.match(reply, /capped/);
  assert.equal(settings.get().maxTradeQuote, 100);
});

test("LLM desk: when every model is down, the rule-based seats take the round", async () => {
  const down: LlmClient = { enabled: true, json: async () => { throw new Error("503 no capacity"); } };
  const { feed, desk } = setup(down);
  await feed.pollOnce();
  await desk.restore();
  await desk.runNow();
  assert.equal(desk.lastDecision?.proposal.source, "rules");
  assert.match(desk.lastDecision!.proposal.reason, /models unavailable/);
});

test("LLM desk: invalid analyst output holds; officer veto stops the trade", async () => {
  let call = 0;
  const llm: LlmClient = {
    enabled: true,
    json: async () => {
      call++;
      if (call === 1) return { garbage: true };
      if (call === 2) return { action: "buy", marketId: "HSK", sizeQuote: 30, confidence: 0.8, reason: "test" };
      return { verdict: "veto", reason: "edge smaller than fees" };
    },
  };
  const { feed, desk, journal } = setup(llm);
  await feed.pollOnce();
  await desk.restore();
  await desk.runNow();
  assert.equal(desk.lastDecision?.outcome, "hold");
  await desk.runNow();
  assert.match(desk.lastDecision!.outcome, /vetoed/);
  assert.equal(journal.entries("fill").length, 0);
});

test("live: deposits and withdrawals change equity but not profit; gas counts as a cost; a restart replays it", async () => {
  const { config, feed, journal, settings, desk } = setup();
  const quote = config.markets[0].quote;
  const hsk = config.markets.find((m) => m.id === "HSK")!;
  // Fake wallet. Its "WHSK" is the quote token, so native HSK above the gas reserve counts as cash.
  const bal: Record<string, number> = { [quote.address]: 100, [hsk.base.address]: 0 };
  let native = 1.02;
  const trader = {
    address: "0x0000000000000000000000000000000000000001",
    network: { whsk: quote.address },
    tokenBalance: async (a: string) => bal[a] ?? 0,
    nativeBalance: async () => native,
  } as any;
  (desk.d as any).trader = trader;
  await feed.pollOnce();
  await desk.restore();
  assert.equal(desk.view().equity, 101);
  assert.equal(desk.view().totalPnl, 0);

  bal[quote.address] += 50; // deposit
  let s = await desk.reconcile();
  assert.deepEqual(s.map((x) => x.kind), ["deposit"]);
  assert.ok(Math.abs(desk.view().equity - 151) < 1e-9);
  assert.ok(Math.abs(desk.view().totalPnl) < 1e-9, "a deposit is not profit");
  assert.ok(Math.abs(desk.view().dayPnl) < 1e-9);

  native -= 0.001; // gas for a swap
  s = await desk.reconcile();
  assert.deepEqual(s.map((x) => x.kind), ["gas"]);
  assert.ok(Math.abs(desk.view().totalPnl + 0.001) < 1e-9, "gas is a cost");

  bal[quote.address] -= 30; // withdrawal
  s = await desk.reconcile();
  assert.deepEqual(s.map((x) => x.kind), ["withdrawal"]);
  assert.ok(Math.abs(desk.view().totalPnl + 0.001) < 1e-9, "a withdrawal is not a loss");

  bal[hsk.base.address] = 100; // someone sends 100 HSK tokens
  s = await desk.reconcile();
  assert.deepEqual(s.map((x) => x.kind), ["deposit"]);
  assert.equal(desk.view().positions[0].marketId, "HSK");
  assert.ok(Math.abs(desk.view().totalPnl + 0.001) < 1e-9);

  assert.deepEqual(await desk.reconcile(), [], "nothing changed, nothing recorded");
  const before = desk.view();

  // Restart: rebuilt from the journal, matches the wallet, so no new entries.
  const desk2 = new Desk({ ...desk.d, journal: new Journal(journal.path), settings, trader });
  await desk2.restore();
  const after = desk2.view();
  assert.ok(Math.abs(after.equity - before.equity) < 1e-9);
  assert.ok(Math.abs(after.totalPnl - before.totalPnl) < 1e-9);
  assert.equal(new Journal(journal.path).entries("balance_sync").length, 4);
  assert.equal(Journal.verifyFile(journal.path).ok, true);
});

test("owner order: the officer's veto is shown but does not stop it; the risk engine still caps it", async () => {
  const llm: LlmClient = { enabled: true, json: async () => ({ verdict: "veto", reason: "no edge after fees" }) };
  const { feed, desk, journal, settings } = setup(llm);
  await feed.pollOnce();
  await desk.restore();
  const out = await desk.chatOrder("buy", "HSK", 20);
  assert.doesNotMatch(out, /vetoed/);
  assert.equal(journal.entries("fill").length, 1);
  assert.ok(desk.events.some((e) => e.type === "review" && e.review.verdict === "veto"));
  // Hard limits still apply to the owner: an order far above the per-trade ceiling is cut or blocked.
  const big = await desk.chatOrder("buy", "HSK", settings.ceilings.maxTradeQuote * 10);
  const fills = journal.entries("fill");
  assert.ok(fills.length === 1 || (fills.at(-1)!.data as any).quoteQty <= settings.get().maxTradeQuote + 1e-9, big);
});

test("visitor suggestion: an officer veto still stops it", async () => {
  const llm: LlmClient = { enabled: true, json: async () => ({ verdict: "veto", reason: "no edge after fees" }) };
  const { feed, desk, journal } = setup(llm);
  await feed.pollOnce();
  await desk.restore();
  const out = await desk.visitorSuggestion("buy", "HSK", 5);
  assert.match(out, /vetoed/);
  assert.equal(journal.entries("fill").length, 0);
});

test("fees are counted on their own: trading P&L before fees excludes them, net P&L includes them", async () => {
  const { feed, desk } = setup();
  await feed.pollOnce();
  await desk.restore();
  await desk.chatOrder("buy", "HSK", 20);
  const v = desk.view();
  assert.ok(v.feesTotal > 0 && v.feesDay === v.feesTotal);
  assert.ok(Math.abs(v.tradingPnl - (v.totalPnl + v.feesTotal)) < 1e-9);
  assert.ok(Math.abs(v.tradingPnl) < 1e-3, `right after a buy at the mark, trading P&L is ~0, got ${v.tradingPnl}`);
  assert.ok(v.totalPnl < 0, "net P&L still shows the fee");
});

test("desk rounds survive a restart and round numbers carry on", async () => {
  const a = setup();
  await a.feed.pollOnce();
  await a.desk.restore();
  await a.desk.runNow();
  await a.desk.chatOrder("buy", "HSK", 10);
  const lastRound = Math.max(...a.desk.events.map((e) => e.round ?? 0));
  const n = a.desk.events.length;
  // A second desk on the same data folder, as after a redeploy.
  const journal = new Journal(join(a.dir, "journal.jsonl"));
  const settings = new SettingsStore(join(a.dir, "settings.json"), a.config.ceilings, a.config.defaultTargets, a.config.markets.map((m) => m.id));
  const b = new Desk({ config: a.config, feed: a.feed, reader: a.reader, journal, settings, llm: noLlm });
  await b.restore();
  assert.ok(b.events.length >= n);
  await b.runNow();
  assert.equal(Math.max(...b.events.map((e) => e.round ?? 0)), lastRound + 1);
});
