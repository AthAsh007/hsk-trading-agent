import { test } from "node:test";
import assert from "node:assert/strict";
import { findMarketId } from "../src/market/ids";
import { parseProposal } from "../src/desk/schemas";
import { TESTNET_MARKETS, MAINNET_MARKETS, loadConfig } from "../src/config";

const testnet = TESTNET_MARKETS.map((m) => m.id);
const mainnet = MAINNET_MARKETS.map((m) => m.id);

test("market ids match whatever case or prefix people and models use", () => {
  for (const [typed, want] of [["tWETH", "tWETH"], ["TWETH", "tWETH"], ["eth", "tWETH"], ["WETH", "tWETH"], ["hsk", "tHSK"], ["btc", "tWBTC"]] as const)
    assert.equal(findMarketId(typed, testnet), want, typed);
  for (const [typed, want] of [["WHSK", "HSK"], ["eth", "ETH"], ["wbtc", "BTC"]] as const) assert.equal(findMarketId(typed, mainnet), want, typed);
  assert.equal(findMarketId("doge", testnet), undefined);
  assert.equal(findMarketId(null, testnet), undefined);
});

test("an analyst answer in upper case still reaches a mixed-case market", () => {
  const p = parseProposal({ action: "buy", marketId: "TWETH", sizeQuote: 5, confidence: 0.7, reason: "pool under Gate.io" }, testnet);
  assert.equal(p.action, "buy");
  assert.equal(p.marketId, "tWETH");
});

test("testnet markets share one quote token and each has a reference pair", () => {
  assert.equal(new Set(TESTNET_MARKETS.map((m) => m.quote.address)).size, 1);
  for (const m of TESTNET_MARKETS) assert.ok(m.refPair, m.id);
});

test("TARGETS accepts any case", () => {
  const c = loadConfig({ MODE: "testnet", PRIVATE_KEY: "0x" + "11".repeat(32), TARGETS: "tweth, BTC" });
  assert.deepEqual(c.defaultTargets, ["tWETH", "tWBTC"]);
});
