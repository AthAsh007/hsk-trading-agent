import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { Config } from "../config";
import type { Desk } from "../desk/desk";
import type { MarketFeed } from "../market/feed";
import type { Journal } from "../state/journal";
import type { SettingsStore } from "../state/settings";
import { handleChat, type ChatDeps } from "./chat";

const here = dirname(fileURLToPath(import.meta.url));
const INDEX = join(here, "..", "..", "public", "index.html");

export interface ServerDeps extends ChatDeps {
  config: Config;
  feed: MarketFeed;
  journal: Journal;
  settings: SettingsStore;
  desk: Desk;
  walletAddress?: string;
}

function send(res: ServerResponse, status: number, body: unknown, type = "application/json"): void {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

async function readBody(req: IncomingMessage, limit = 4_096): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function authorized(req: IncomingMessage, token?: string): boolean {
  if (!token) return true;
  const url = new URL(req.url ?? "/", "http://x");
  const given = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "") || url.searchParams.get("token") || "";
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function snapshotState(d: ServerDeps) {
  const s = d.settings.get();
  const pv = d.desk.view();
  return {
    team: d.config.teamName,
    mode: d.config.mode,
    network: d.config.tradeNetwork?.name ?? `${d.config.priceNetwork.name} (prices only)`,
    explorer: (d.config.tradeNetwork ?? d.config.priceNetwork).explorer,
    wallet: d.walletAddress,
    llm: d.llm.enabled ? `${d.llm.label} (rules if all fail)` : `rules (no ${d.config.llm.provider} key)`,
    settings: s,
    ceilings: d.config.ceilings,
    portfolio: pv,
    markets: d.feed.views().map((v) => ({ id: v.market.id, pair: `${v.market.base.symbol}/${v.market.quote.symbol}`, fee: v.market.fee, pool: v.market.pool, ...v.snapshot, indicators: v.indicators })),
    series: Object.fromEntries(d.config.markets.map((m) => [m.id, d.feed.series(m.id, 240)])),
    equityHistory: d.desk.equityHistory.slice(-480),
    fills: d.desk.portfolio.fills.slice(-50).reverse(),
    events: d.desk.events.slice(-80),
    journal: { entries: d.journal.length, head: d.journal.head },
  };
}

export function startServer(d: ServerDeps): Server & { broadcast: (type: string, data: unknown) => void } {
  const clients = new Set<ServerResponse>();
  const html = () => readFileSync(INDEX, "utf8");

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    try {
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) return send(res, 200, html(), "text/html; charset=utf-8");
      if (req.method === "GET" && url.pathname === "/healthz") return send(res, 200, { ok: true });

      // Everything below shows balances or changes settings: token required when one is set.
      if (!authorized(req, d.config.dashboardToken)) return send(res, 401, { error: "missing or wrong dashboard token" });

      if (req.method === "GET" && url.pathname === "/api/state") return send(res, 200, snapshotState(d));
      if (req.method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
        res.write(`event: state\ndata: ${JSON.stringify(snapshotState(d))}\n\n`);
        clients.add(res);
        req.on("close", () => clients.delete(res));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/chat") {
        const body = JSON.parse(await readBody(req)) as { text?: string };
        const text = String(body.text ?? "").slice(0, 500);
        if (!text.trim()) return send(res, 400, { error: "empty message" });
        broadcast("chat", { from: "user", text, ts: Date.now() });
        const reply = await handleChat(text, d, "dashboard");
        broadcast("chat", { from: "desk", text: reply, ts: Date.now() });
        broadcast("state", snapshotState(d));
        return send(res, 200, { reply });
      }
      if (req.method === "POST" && url.pathname === "/api/kill") {
        const reply = await handleChat("kill", d, "dashboard-button");
        broadcast("chat", { from: "desk", text: reply, ts: Date.now() });
        broadcast("state", snapshotState(d));
        return send(res, 200, { reply });
      }
      return send(res, 404, { error: "not found" });
    } catch (err) {
      return send(res, 500, { error: (err as Error).message });
    }
  });

  function broadcast(type: string, data: unknown): void {
    const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of clients) c.write(msg);
  }

  // Keep proxies from closing idle streams.
  setInterval(() => {
    for (const c of clients) c.write(": ping\n\n");
  }, 25_000).unref();

  server.listen(d.config.port, d.config.host);
  return Object.assign(server, { broadcast });
}
