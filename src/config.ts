import { readFileSync, existsSync } from "node:fs";
import { z } from "zod";
import type { Ceilings, Market, Mode, RiskLevel, Settings } from "./types";
import type { Route } from "./desk/llm";
import { findMarketId } from "./market/ids";

// ---- Network constants. Every address here was checked on-chain (see README "Verified addresses"). ----

export interface Network {
  chainId: number;
  name: string;
  rpcUrl: string;
  router: `0x${string}`; // SwapRouter02 (no deadline field in exactInputSingle)
  factory: `0x${string}`;
  quoter?: `0x${string}`; // QuoterV2
  whsk: `0x${string}`;
  explorer: string;
}

export const MAINNET: Omit<Network, "rpcUrl"> = {
  chainId: 177,
  name: "HSK Chain",
  router: "0x2c16f75b95cf1390c328ab70e2cee7f4b80bd8f3",
  factory: "0x972ca9d1662f5e029cd18327d29026532e84c742",
  quoter: "0x603f70466fddbe3f238220b9a74fff419a2bbfdd",
  whsk: "0xb210d2120d57b758ee163cffb43e73728c471cf1",
  explorer: "https://hsk.blockscout.com",
};

export const TESTNET: Omit<Network, "rpcUrl"> = {
  chainId: 133,
  name: "HSK Chain Testnet",
  router: "0xa6914e66690c6794244b5f66a09eaebf66254237",
  factory: "0x2dc2c21d1049f786c535bf9d45f999db5474f3a0",
  whsk: "0xca8aaceec5db1e91b9ed3a344ba026c4a2b3ebf6",
  explorer: "https://testnet-explorer.hsk.xyz",
};

const USDT_MAIN = { symbol: "USDT", address: "0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029", decimals: 6 } as const;

export const MAINNET_MARKETS: Market[] = [
  {
    id: "HSK",
    base: { symbol: "WHSK", address: MAINNET.whsk, decimals: 18 },
    quote: USDT_MAIN,
    fee: 3000,
    pool: "0x4ff515761864e7838b0adb8b5b2b8b7a068905dc",
    refPair: "HSK_USDT",
  },
  {
    id: "ETH",
    base: { symbol: "WETH", address: "0xefd4bc9afd210517803f293ababd701caeecdfd0", decimals: 18 },
    quote: USDT_MAIN,
    fee: 3000,
    pool: "0xb92b79ed6b370d5cfee2e14b1d0983c258304c16",
    refPair: "ETH_USDT",
  },
  {
    id: "BTC",
    base: { symbol: "WBTC", address: "0x6119ca49a79f5825c8b345f8d7ac36b272565b14", decimals: 8 },
    quote: USDT_MAIN,
    fee: 3000,
    pool: "0xd9ea2ce468957ba49ccc38c4758ed6ecd561449a",
    refPair: "BTC_USDT",
  },
];

// The deep testnet set on HSKSwap's testnet factory: about 50M tUSDT per pool, created 2026-11-21.
// An operator contract (0x0665…c4cf) rebalances them toward real prices, so they move and Gate.io works as the reference.
// tUSDT: claim() on the faucet contract 0x4e60901ec6ac8dd9f6b8e6ff152d66966da44240 mints 10,000 to the caller.
const TUSDT = { symbol: "tUSDT", address: "0x5a59130edc19ee24151d2e87464e053eea5cc1cd", decimals: 6 } as const;

export const TESTNET_MARKETS: Market[] = [
  {
    id: "tHSK",
    base: { symbol: "tHSK", address: "0x4b7f5d3ae4b159b8bae47ea5e7d4c9381686fb5c", decimals: 18 },
    quote: TUSDT,
    fee: 3000,
    pool: "0x435cb3e69b3c079efffdb94b0ab97d12a3d39dfa",
    refPair: "HSK_USDT",
  },
  {
    id: "tWETH",
    base: { symbol: "tWETH", address: "0x6dbf8fe17c6cd855119945d17f6890c97d9f6d49", decimals: 18 },
    quote: TUSDT,
    fee: 3000,
    pool: "0xb0875232303b21b1f5f3e6d4958cba3c3d595107",
    refPair: "ETH_USDT",
  },
  {
    id: "tWBTC",
    base: { symbol: "tWBTC", address: "0xe82ca07081a5ddce2ec220f81156ae8a18cd14d8", decimals: 8 },
    quote: TUSDT,
    fee: 3000,
    pool: "0xa6c3aaf23053b788cb9e8c4e29b8de1bbe27c93f",
    refPair: "BTC_USDT",
  },
];

/** The first testnet market (thin, never moves). Kept so it can be put back with MARKETS_JSON. */
export const TESTNET_SWA_MARKET: Market = {
  id: "SWA",
  base: { symbol: "SWA", address: "0xd3c832588633bfceb7b3cd68ced3b15f99c270a3", decimals: 18 },
  quote: { symbol: "WHSK", address: TESTNET.whsk, decimals: 18 },
  fee: 3000,
  pool: "0x229e13454e67c76c7770388a95b0b9a31096b2e5",
};

// ---- Env parsing ----

const num = (def: number) => z.coerce.number().finite().default(def);
const bool = z
  .string()
  .optional()
  .transform((v) => v === "true" || v === "1" || v === "yes");

const EnvSchema = z.object({
  MODE: z.enum(["paper", "testnet", "mainnet"]).default("paper"),
  TEAM_NAME: z.string().default("HSK Trading Desk"),
  MAINNET_RPC_URL: z.string().url().default("https://mainnet.hsk.xyz"),
  TESTNET_RPC_URL: z.string().url().default("https://testnet.hsk.xyz"),
  MAINNET_TRADING_ENABLED: bool,
  PRIVATE_KEY: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/, "PRIVATE_KEY must be 0x followed by 64 hex characters")
    .optional()
    .or(z.literal("").transform(() => undefined)),
  // Providers tried in this order; one without a key is skipped. Within each, models in the order listed.
  LLM_ORDER: z.string().default("openrouter,tenzro"),
  TENZRO_API_KEY: z.string().optional(),
  TENZRO_BASE_URL: z.string().url().default("https://api.tenzro.xyz/v1"),
  // Free Tenzro models, tried in order when one has no capacity or no credits.
  TENZRO_MODELS: z.string().default("qwen3.8-27b,qwen3.5-4b"),
  OPENROUTER_API_KEY: z.string().optional(),
  // Paid model first, then free ones as the fallback when credits run out.
  OPENROUTER_MODELS: z.string().default("baidu/ernie-5.5-flash-preview:free,openrouter/free,google/gemma-4-31b-it:free"),
  LLM_RISK_MODEL: z.string().optional(),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_ALLOWED_CHAT_IDS: z.string().optional(),
  HOST: z.string().default("127.0.0.1"),
  PORT: num(8787),
  DASHBOARD_TOKEN: z.string().optional(),
  // Behind Dokploy/Traefik: read the visitor address from X-Forwarded-For for rate limits.
  TRUST_PROXY: bool,
  DATA_DIR: z.string().default("./data"),
  PAPER_START_QUOTE: num(1000),
  POLL_INTERVAL_SEC: num(15),
  MARKETS_JSON: z.string().optional(),
  TARGETS: z.string().optional(),
  HARD_MAX_TRADE_QUOTE: num(100),
  HARD_MAX_POSITION_QUOTE: num(300),
  HARD_MAX_TRADES_PER_HOUR: num(6),
  HARD_MIN_COOLDOWN_SEC: num(60),
  HARD_MIN_DECISION_INTERVAL_SEC: num(30),
  HARD_DAILY_LOSS_LIMIT_QUOTE: num(50),
  HARD_MAX_STOP_LOSS_PCT: num(10),
  HARD_MAX_SLIPPAGE_BPS: num(100),
  HARD_MIN_LIQUIDITY_QUOTE: num(1000),
});

const MarketsSchema = z.array(
  z.object({
    id: z.string().min(1),
    base: z.object({ symbol: z.string(), address: z.string().regex(/^0x[0-9a-fA-F]{40}$/), decimals: z.number().int() }),
    quote: z.object({ symbol: z.string(), address: z.string().regex(/^0x[0-9a-fA-F]{40}$/), decimals: z.number().int() }),
    fee: z.number().int(),
    pool: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    refPair: z.string().optional(),
  }),
);

/** Absolute cap for mainnet, in quote units, no matter what .env says. */
export const MAINNET_ABSOLUTE_MAX_TRADE = 100;

export interface Config {
  mode: Mode;
  teamName: string;
  /** Where prices come from. In paper mode this is mainnet (read-only). */
  priceNetwork: Network;
  /** Where orders are sent. Undefined in paper mode. */
  tradeNetwork?: Network;
  privateKey?: `0x${string}`;
  markets: Market[];
  ceilings: Ceilings;
  defaultTargets: string[];
  /** Fallback chain for the AI seats, across providers. Empty = rule-based desk. */
  llmRoutes: Route[];
  /** Preferred first model for the risk officer (the rest of the chain still applies). */
  riskModel?: string;
  telegramToken?: string;
  telegramAllowed: string[];
  host: string;
  port: number;
  dashboardToken?: string;
  trustProxy: boolean;
  dataDir: string;
  paperStartQuote: number;
  pollIntervalSec: number;
}

/** Minimal .env reader so nothing extra has to be installed. Existing env vars win. */
export function loadDotEnv(path = ".env"): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

/** Free OpenRouter models end in ":free"; "openrouter/free" routes only to free models. */
export const isFreeOpenRouterModel = (m: string) => m.endsWith(":free") || m === "openrouter/free";

const list = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const e = EnvSchema.parse(env);
  const mode: Mode = e.MODE;

  const mainnet: Network = { ...MAINNET, rpcUrl: e.MAINNET_RPC_URL };
  const testnet: Network = { ...TESTNET, rpcUrl: e.TESTNET_RPC_URL };

  let markets: Market[] = mode === "testnet" ? TESTNET_MARKETS : MAINNET_MARKETS;
  if (e.MARKETS_JSON) markets = MarketsSchema.parse(JSON.parse(e.MARKETS_JSON)) as Market[];

  const quotes = new Set(markets.map((m) => m.quote.address.toLowerCase()));
  if (quotes.size !== 1) throw new Error("All markets must share one quote token, so P&L is counted in one currency.");

  const ceilings: Ceilings = {
    maxTradeQuote: e.HARD_MAX_TRADE_QUOTE,
    maxPositionQuote: e.HARD_MAX_POSITION_QUOTE,
    maxTradesPerHour: e.HARD_MAX_TRADES_PER_HOUR,
    minCooldownSec: e.HARD_MIN_COOLDOWN_SEC,
    minDecisionIntervalSec: e.HARD_MIN_DECISION_INTERVAL_SEC,
    dailyLossLimitQuote: e.HARD_DAILY_LOSS_LIMIT_QUOTE,
    maxStopLossPct: e.HARD_MAX_STOP_LOSS_PCT,
    maxSlippageBps: e.HARD_MAX_SLIPPAGE_BPS,
    minLiquidityQuote: e.HARD_MIN_LIQUIDITY_QUOTE,
  };
  for (const [k, v] of Object.entries(ceilings)) if (!(v >= 0)) throw new Error(`ceiling ${k} must be >= 0`);

  if (mode !== "paper" && !e.PRIVATE_KEY) throw new Error(`MODE=${mode} needs PRIVATE_KEY (a throwaway wallet) in .env`);
  if (mode === "mainnet") {
    if (!e.MAINNET_TRADING_ENABLED) throw new Error("MODE=mainnet refuses to start: set MAINNET_TRADING_ENABLED=true to trade real funds.");
    for (const k of ["HARD_MAX_TRADE_QUOTE", "HARD_MAX_POSITION_QUOTE", "HARD_DAILY_LOSS_LIMIT_QUOTE"]) {
      if (!env[k]) throw new Error(`MODE=mainnet refuses to start: set ${k} explicitly in .env.`);
    }
    if (ceilings.maxTradeQuote > MAINNET_ABSOLUTE_MAX_TRADE)
      throw new Error(`MODE=mainnet refuses to start: HARD_MAX_TRADE_QUOTE is above ${MAINNET_ABSOLUTE_MAX_TRADE}.`);
  }

  // Visitors can watch, ask and suggest; only the owner token can change limits, pause or kill.
  // A short owner token is easy to guess, so refuse it.
  if (e.DASHBOARD_TOKEN && e.DASHBOARD_TOKEN.length < 24)
    throw new Error("DASHBOARD_TOKEN must be 24+ random characters (e.g. openssl rand -hex 24), or empty for no owner access over the web.");

  // Project rule: OpenRouter is used with free models only (the key shares credit with other work).
  const paid = list(e.OPENROUTER_MODELS).filter((m) => !isFreeOpenRouterModel(m));
  if (e.OPENROUTER_API_KEY && paid.length) throw new Error(`OPENROUTER_MODELS may only list free models (ending in ":free", or "openrouter/free"). Remove: ${paid.join(", ")}`);

  const ids = markets.map((m) => m.id);
  const targets = e.TARGETS ? [...new Set(e.TARGETS.split(",").map((s) => findMarketId(s, ids)).filter((s): s is string => !!s))] : ids;

  return {
    mode,
    teamName: e.TEAM_NAME,
    priceNetwork: mode === "testnet" ? testnet : mainnet,
    tradeNetwork: mode === "paper" ? undefined : mode === "testnet" ? testnet : mainnet,
    privateKey: e.PRIVATE_KEY as `0x${string}` | undefined,
    markets,
    ceilings,
    defaultTargets: targets.length ? targets : ids,
    llmRoutes: list(e.LLM_ORDER).flatMap((prov): Route[] => {
      if (prov === "openrouter" && e.OPENROUTER_API_KEY)
        return list(e.OPENROUTER_MODELS).map((model) => ({ provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1", apiKey: e.OPENROUTER_API_KEY!, model, jsonMode: true }));
      if (prov === "tenzro" && e.TENZRO_API_KEY)
        return list(e.TENZRO_MODELS).map((model) => ({ provider: "tenzro", baseUrl: e.TENZRO_BASE_URL, apiKey: e.TENZRO_API_KEY!, model, jsonMode: false }));
      return [];
    }),
    riskModel: e.LLM_RISK_MODEL || undefined,
    telegramToken: e.TELEGRAM_BOT_TOKEN || undefined,
    telegramAllowed: (e.TELEGRAM_ALLOWED_CHAT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    host: e.HOST,
    port: e.PORT,
    dashboardToken: e.DASHBOARD_TOKEN || undefined,
    trustProxy: e.TRUST_PROXY,
    dataDir: e.DATA_DIR,
    paperStartQuote: e.PAPER_START_QUOTE,
    pollIntervalSec: Math.max(5, e.POLL_INTERVAL_SEC),
  };
}

// ---- Risk presets and clamping ----

const PRESETS: Record<RiskLevel, { size: number; stop: number; slip: number; trades: number; loss: number }> = {
  low: { size: 0.25, stop: 0.3, slip: 0.3, trades: 0.34, loss: 0.5 },
  medium: { size: 0.5, stop: 0.5, slip: 0.5, trades: 0.67, loss: 0.75 },
  high: { size: 1, stop: 1, slip: 1, trades: 1, loss: 1 },
};

export function presetSettings(level: RiskLevel, c: Ceilings, targets: string[]): Settings {
  const p = PRESETS[level];
  return clampSettings(
    {
      maxTradeQuote: c.maxTradeQuote * p.size,
      maxPositionQuote: c.maxPositionQuote * p.size,
      maxTradesPerHour: Math.max(1, Math.floor(c.maxTradesPerHour * p.trades)),
      cooldownSec: Math.max(c.minCooldownSec, 120),
      decisionIntervalSec: Math.max(c.minDecisionIntervalSec, 60),
      dailyLossLimitQuote: c.dailyLossLimitQuote * p.loss,
      stopLossPct: c.maxStopLossPct * p.stop,
      takeProfitPct: level === "low" ? 3 : level === "medium" ? 5 : 8,
      maxSlippageBps: Math.max(5, Math.round(c.maxSlippageBps * p.slip)),
      minLiquidityQuote: c.minLiquidityQuote,
      riskLevel: level,
      targets,
      paused: false,
      killSwitch: false,
    },
    c,
  );
}

/** Pull every setting back inside the hard ceilings. Used on load and after every chat change. */
export function clampSettings(s: Settings, c: Ceilings): Settings {
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo));
  return {
    ...s,
    maxTradeQuote: clamp(s.maxTradeQuote, 0, c.maxTradeQuote),
    maxPositionQuote: clamp(s.maxPositionQuote, 0, c.maxPositionQuote),
    maxTradesPerHour: Math.floor(clamp(s.maxTradesPerHour, 0, c.maxTradesPerHour)),
    cooldownSec: clamp(s.cooldownSec, c.minCooldownSec, 86_400),
    decisionIntervalSec: clamp(s.decisionIntervalSec, c.minDecisionIntervalSec, 86_400),
    dailyLossLimitQuote: clamp(s.dailyLossLimitQuote, 0, c.dailyLossLimitQuote),
    stopLossPct: clamp(s.stopLossPct, 0.1, c.maxStopLossPct),
    takeProfitPct: clamp(s.takeProfitPct, 0.1, 100),
    maxSlippageBps: clamp(s.maxSlippageBps, 1, c.maxSlippageBps),
    minLiquidityQuote: clamp(s.minLiquidityQuote, c.minLiquidityQuote, Number.MAX_SAFE_INTEGER),
  };
}
