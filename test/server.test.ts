// Tries to break or stop the desk the way a public visitor could.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfig } from "../src/config";
import { Desk } from "../src/desk/desk";
import { quoteFromPool } from "../src/chain/price";
import { MarketFeed } from "../src/market/feed";
import { Journal } from "../src/state/journal";
import { SettingsStore } from "../src/state/settings";
import { startServer } from "../src/server/http";
import type { LlmClient, Market, PoolState, Side } from "../src/types";

const TOKEN = "owner-token-0123456789abcdef";
const noLlm: LlmClient = { enabled: false, json: async () => ({}) };

async function boot(chatPerMinute = 100) {
  const dir = mkdtempSync(join(tmpdir(), "hskdesk-srv-"));
  const config = loadConfig({ MODE: "paper", DATA_DIR: dir, HOST: "127.0.0.1", PORT: "0", DASHBOARD_TOKEN: TOKEN, HARD_MIN_LIQUIDITY_QUOTE: "100" });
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
  await feed.pollOnce();
  const journal = new Journal(join(dir, "journal.jsonl"));
  const settings = new SettingsStore(join(dir, "settings.json"), config.ceilings, config.defaultTargets, config.markets.map((m) => m.id));
  const desk = new Desk({ config, feed, reader, journal, settings, llm: noLlm });
  await desk.restore();
  const server = startServer({ desk, settings, journal, llm: noLlm, marketIds: config.markets.map((m) => m.id), config, feed, chatPerMinute });
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const chat = async (text: string, token?: string) => {
    const r = await fetch(`${base}/api/chat`, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ text }) });
    return { status: r.status, reply: ((await r.json()) as { reply?: string }).reply ?? "" };
  };
  return { server, base, chat, settings, desk, journal, dir };
}

test("visitors can watch, but cannot pause, kill, unkill, resume or change limits", async () => {
  const { server, base, chat, settings } = await boot();
  try {
    const st = (await (await fetch(`${base}/api/state`)).json()) as { role: string; portfolio: unknown };
    assert.equal(st.role, "public");
    assert.ok(st.portfolio);
    for (const cmd of ["pause", "kill", "unkill", "resume", "risk high", "size 1", "assets BTC", "stop 9", "run", "/kill", "긴급정지"]) {
      const r = await chat(cmd);
      assert.match(r.reply, /owner|운영자/, `${cmd} should be refused, got: ${r.reply}`);
    }
    const s = settings.get();
    assert.equal(s.paused, false);
    assert.equal(s.killSwitch, false);
    assert.equal(s.riskLevel, "medium");
    const kill = await fetch(`${base}/api/kill`, { method: "POST" });
    assert.equal(kill.status, 403);
    assert.equal(settings.get().killSwitch, false);
    // A wrong token is just a visitor.
    assert.equal((await fetch(`${base}/api/kill`, { method: "POST", headers: { Authorization: "Bearer nope" } })).status, 403);
  } finally {
    server.close();
  }
});

test("the owner token can do everything", async () => {
  const { server, base, chat, settings } = await boot();
  try {
    const st = (await (await fetch(`${base}/api/state?token=${TOKEN}`)).json()) as { role: string };
    assert.equal(st.role, "admin");
    await chat("pause", TOKEN);
    assert.equal(settings.get().paused, true);
    assert.equal((await fetch(`${base}/api/kill`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } })).status, 200);
    assert.equal(settings.get().killSwitch, true);
  } finally {
    server.close();
  }
});

test("visitor suggestions are capped, cooled down, and still reviewed", async () => {
  const { server, chat, desk, journal } = await boot();
  try {
    const first = await chat("buy HSK 999");
    assert.match(first.reply, /^filled|blocked|vetoed/);
    const p = desk.events.find((e) => e.type === "proposal");
    assert.ok(p && p.type === "proposal" && p.proposal.source === "visitor");
    assert.ok(p.proposal.sizeQuote! <= 25, `visitor size capped at half the per-trade limit, got ${p.proposal.sizeQuote}`);
    assert.ok(desk.events.some((e) => e.type === "review"), "the risk officer reviewed it");
    const second = await chat("buy HSK 1");
    assert.match(second.reply, /one visitor suggestion every/);
    assert.ok(journal.entries("fill").length <= 1);
  } finally {
    server.close();
  }
});

test("chat is rate limited per visitor; bad input does not crash the server", async () => {
  const { server, base, chat } = await boot(8);
  try {
    assert.equal((await fetch(`${base}/api/chat`, { method: "POST", body: "{not json" })).status, 400);
    assert.equal((await fetch(`${base}/api/chat`, { method: "POST", body: "x".repeat(10_000) })).status, 413);
    const codes: number[] = [];
    for (let i = 0; i < 8; i++) codes.push((await chat("status")).status);
    assert.equal(codes.filter((c) => c === 200).length, 6); // the two bad requests above count too
    assert.equal(codes.at(-1), 429);
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
  } finally {
    server.close();
  }
});

test("testnet recovers from a damaged journal or settings file; mainnet refuses", () => {
  const dir = mkdtempSync(join(tmpdir(), "hskdesk-rec-"));
  const jp = join(dir, "journal.jsonl");
  writeFileSync(jp, '{"broken":\n');
  assert.throws(() => new Journal(jp, "throw"));
  const j = new Journal(jp, "archive");
  assert.ok(j.recovered?.archivedTo.includes(".broken-"));
  assert.equal(j.length, 0);

  const cfg = loadConfig({});
  const sp = join(dir, "settings.json");
  writeFileSync(sp, "{nope");
  assert.equal(new SettingsStore(sp, cfg.ceilings, ["HSK"], ["HSK"], false).get().killSwitch, false);
  writeFileSync(sp, "{nope");
  assert.equal(new SettingsStore(sp, cfg.ceilings, ["HSK"], ["HSK"], true).get().killSwitch, true);
});
