import { join } from "node:path";
import { PoolReader, Trader } from "./chain/client";
import { loadConfig, loadDotEnv } from "./config";
import { Desk } from "./desk/desk";
import { OpenRouterClient } from "./desk/llm";
import { MarketFeed } from "./market/feed";
import { startServer } from "./server/http";
import { Journal } from "./state/journal";
import { SettingsStore } from "./state/settings";
import { TelegramBot } from "./telegram/bot";

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  const dataDir = join(config.dataDir, config.mode);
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

  const journal = new Journal(join(dataDir, "journal.jsonl"));
  const ids = config.markets.map((m) => m.id);
  const settings = new SettingsStore(join(dataDir, "settings.json"), config.ceilings, config.defaultTargets, ids);
  const llm = new OpenRouterClient(config.openrouterKey, config.analystModel, config.teamName);

  const desk = new Desk({ config, feed, reader, trader, journal, settings, llm });
  await desk.restore();

  const chatDeps = { desk, settings, journal, llm, model: config.analystModel, marketIds: ids };
  const server = startServer({ ...chatDeps, config, feed, walletAddress: trader?.address, onSettings: () => server.broadcast("state", null) });
  // onSettings above sends a lightweight nudge; the dashboard refetches state on it.

  const bot = config.telegramToken ? new TelegramBot(config.telegramToken, config.telegramAllowed, { ...chatDeps }) : undefined;
  bot?.start();

  desk.on("event", (e) => {
    server.broadcast("desk", e);
    bot?.notify(e, desk.portfolio.quoteSymbol);
    if (e.type === "fill" || e.type === "blocked" || e.type === "error") log(`${e.type}: ${JSON.stringify(e).slice(0, 300)}`);
  });
  feed.on("update", () => server.broadcast("tick", null));

  feed.start();
  desk.start();

  const s = settings.get();
  log(`${config.teamName} | mode ${config.mode} | ${trader ? `wallet ${trader.address}` : "paper wallet"} | desk ${llm.enabled ? `LLM ${config.analystModel}` : "rule-based (no OpenRouter key)"}`);
  log(`markets ${ids.join(", ")} | targets ${s.targets.join(", ")} | kill switch ${s.killSwitch ? "ON" : "off"} | dashboard http://${config.host}:${config.port}`);

  const shutdown = () => {
    log("shutting down");
    desk.stop();
    feed.stop();
    bot?.stop();
    server.close();
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
