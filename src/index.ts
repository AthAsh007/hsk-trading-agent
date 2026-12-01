import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PoolReader, Trader } from "./chain/client";
import { loadConfig, loadDotEnv } from "./config";
import { Desk } from "./desk/desk";
import { ChatClient } from "./desk/llm";
import { MarketFeed } from "./market/feed";
import { startServer } from "./server/http";
import { Journal } from "./state/journal";
import { SettingsStore } from "./state/settings";
import { TelegramBot } from "./telegram/bot";

/**
 * One folder per mode, as before. If that folder's journal was started in another quote currency
 * (the testnet moved from WHSK to tUSDT), use "<mode>-<quote>" instead, so old books are kept and never mixed in.
 */
function pickDataDir(root: string, mode: string, quote: string): string {
  const plain = join(root, mode);
  const file = join(plain, "journal.jsonl");
  if (!existsSync(file)) return plain;
  try {
    const first = JSON.parse(readFileSync(file, "utf8").split("\n", 1)[0]);
    const was = first?.type === "init" ? first.data?.quoteSymbol : undefined;
    if (was && was !== quote) return join(root, `${mode}-${quote.toLowerCase()}`);
  } catch {
    // A damaged journal is handled by Journal itself.
  }
  return plain;
}

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  const dataDir = pickDataDir(config.dataDir, config.mode, config.markets[0].quote.symbol);
  const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

  const reader = new PoolReader(config.priceNetwork);
  const trader = config.tradeNetwork && config.privateKey ? new Trader(config.tradeNetwork, config.privateKey) : undefined;
  if (trader) {
    const id = await trader.reader.client.getChainId();
    if (id !== config.tradeNetwork!.chainId) throw new Error(`RPC chain id ${id} does not match ${config.tradeNetwork!.chainId}`);
  }

  const feed = new MarketFeed(config.markets, reader, config.pollIntervalSec);
  feed.on("feed-error", (id: string, msg: string) => log(`feed ${id}: ${msg}`));
  await feed.pollOnce();

  const live = config.mode === "mainnet";
  // Mainnet stops on a damaged journal or settings file so a human looks; paper and testnet recover and keep running.
  const journal = new Journal(join(dataDir, "journal.jsonl"), live ? "throw" : "archive");
  if (journal.recovered) {
    log(`journal was damaged (${journal.recovered.reason} at line ${journal.recovered.line}); moved to ${journal.recovered.archivedTo}, starting a new chain`);
    journal.append("recovered", journal.recovered);
  }
  const ids = config.markets.map((m) => m.id);
  const settings = new SettingsStore(join(dataDir, "settings.json"), config.ceilings, config.defaultTargets, ids, live);
  const llm = new ChatClient(config.llmRoutes, config.teamName);

  const desk = new Desk({ config, feed, reader, trader, journal, settings, llm });
  await desk.restore();

  const chatDeps = { desk, settings, journal, llm, model: undefined, marketIds: ids };
  const server = startServer({ ...chatDeps, config, feed, walletAddress: trader?.address, onSettings: () => server.broadcast("tick", null) });
  // onSettings above sends a lightweight nudge; the dashboard refetches state on it.

  const bot = config.telegramToken ? new TelegramBot(config.telegramToken, config.telegramAllowed, { ...chatDeps }) : undefined;
  bot?.start();

  desk.on("status", (st) => server.broadcast("status", st));
  desk.on("event", (e) => {
    server.broadcast("desk", e);
    bot?.notify(e, desk.portfolio.quoteSymbol);
    if (e.type === "fill" || e.type === "blocked" || e.type === "error") log(`${e.type}: ${JSON.stringify(e).slice(0, 300)}`);
  });
  feed.on("update", () => server.broadcast("tick", null));
  desk.on("settings", () => server.broadcast("tick", null));

  // Watchdog: if no price has arrived for a while, something is stuck. Exit so Docker/Dokploy restarts a clean process.
  const staleMs = Math.max(5 * 60_000, config.pollIntervalSec * 20_000);
  setInterval(() => {
    const age = Date.now() - feed.lastUpdateTs;
    if (age > staleMs) {
      log(`watchdog: no price update for ${Math.round(age / 1000)} s, exiting so the container restarts`);
      process.exit(1);
    }
  }, 30_000).unref();

  feed.start();
  desk.start();

  const s = settings.get();
  log(`${config.teamName} | mode ${config.mode} | ${trader ? `wallet ${trader.address}` : "paper wallet"} | desk ${llm.enabled ? `LLM ${llm.label}, rules if all fail` : "rule-based (no model key)"}`);
  log(`markets ${ids.join(", ")} | targets ${s.targets.join(", ")} | kill switch ${s.killSwitch ? "ON" : "off"} | dashboard http://${config.host}:${config.port}`);

  const shutdown = () => {
    log("shutting down");
    desk.stop();
    feed.stop();
    bot?.stop();
    server.close();
    setTimeout(() => process.exit(0), 500).unref();
  };
  // One bad request or a flaky RPC must not take the desk down: log and keep running.
  process.on("unhandledRejection", (err) => log(`unhandled rejection: ${String((err as Error)?.message ?? err).slice(0, 300)}`));
  process.on("uncaughtException", (err) => log(`uncaught exception: ${String(err?.message ?? err).slice(0, 300)}`));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
