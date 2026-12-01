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
import { handleChat, type ChatDeps, type Role } from "./chat";

const here = dirname(fileURLToPath(import.meta.url));
const INDEX = join(here, "..", "..", "public", "index.html");

/** Live dashboard connections: total and per visitor. */
const MAX_STREAMS = 300;
const MAX_STREAMS_PER_IP = 6;

export interface ServerDeps extends ChatDeps {
  config: Config;
  feed: MarketFeed;
  journal: Journal;
  settings: SettingsStore;
  desk: Desk;
  walletAddress?: string;
  /** Public chat messages per visitor per minute (default 8). */
  chatPerMinute?: number;
}

function send(res: ServerResponse, status: number, body: unknown, type = "application/json"): void {
  res.writeHead(status, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
  });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

async function readBody(req: IncomingMessage, limit = 4_096): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Owner = the request carries DASHBOARD_TOKEN. Without a configured token there is no owner access over HTTP. */
export function roleOf(req: IncomingMessage, token?: string): Role {
  if (!token) return "public";
  const url = new URL(req.url ?? "/", "http://x");
  const given = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "") || url.searchParams.get("token") || "";
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b) ? "admin" : "public";
}

/** Client address. Behind Dokploy/Traefik the real one is in X-Forwarded-For (first hop). */
function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  const fwd = trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() : "";
  return fwd || req.socket.remoteAddress || "?";
}

/** Fixed-window rate limiter keyed by visitor. */
export class RateLimiter {
  private hits = new Map<string, { start: number; n: number }>();
  constructor(readonly max: number, readonly windowMs: number) {}
  allow(key: string, now = Date.now()): boolean {
    const h = this.hits.get(key);
    if (!h || now - h.start > this.windowMs) {
      this.hits.set(key, { start: now, n: 1 });
      if (this.hits.size > 10_000) this.hits.clear(); // bound memory under a flood
      return true;
    }
    h.n++;
    return h.n <= this.max;
  }
}

export function snapshotState(d: ServerDeps, role: Role = "public") {
  const s = d.settings.get();
  const pv = d.desk.view();
  return {
    role,
    ownerEnabled: !!d.config.dashboardToken,
    team: d.config.teamName,
    mode: d.config.mode,
    network: d.config.tradeNetwork?.name ?? `${d.config.priceNetwork.name} (prices only)`,
    explorer: (d.config.tradeNetwork ?? d.config.priceNetwork).explorer,
    wallet: d.walletAddress,
    walletStatus: d.desk.wallet,
    faucet: d.config.mode === "testnet" ? "https://faucet.hsk.xyz" : undefined,
    llm: d.llm.enabled ? `${d.llm.label} (rules if all fail)` : "rules (no model key)",
    settings: s,
    ceilings: d.config.ceilings,
    portfolio: pv,
    markets: d.feed.views().map((v) => ({ id: v.market.id, pair: `${v.market.base.symbol}/${v.market.quote.symbol}`, fee: v.market.fee, pool: v.market.pool, ...v.snapshot, indicators: v.indicators, signals: v.signals })),
    series: Object.fromEntries(d.config.markets.map((m) => [m.id, d.feed.series(m.id, 240)])),
    equityHistory: d.desk.equityHistory.slice(-480),
    fills: d.desk.portfolio.fills.slice(-50).reverse(),
    events: d.desk.events.slice(-300),
    seats: d.desk.seats,
    journal: { entries: d.journal.length, head: d.journal.head },
  };
}

export function startServer(d: ServerDeps): Server & { broadcast: (type: string, data: unknown) => void } {
  const clients = new Map<ServerResponse, string>();
  const perIp = new Map<string, number>();
  const chatMax = d.chatPerMinute ?? 8;
  const chatLimit = new RateLimiter(chatMax, 60_000); // per visitor
  const readLimit = new RateLimiter(120, 60_000); // per visitor: 120 state reads a minute
  const trustProxy = d.config.trustProxy;
  let html = readFileSync(INDEX, "utf8");

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const ip = clientIp(req, trustProxy);
    const role = roleOf(req, d.config.dashboardToken);
    try {
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        if (process.env.NODE_ENV !== "production") html = readFileSync(INDEX, "utf8");
        return send(res, 200, html, "text/html; charset=utf-8");
      }
      if (req.method === "GET" && url.pathname === "/healthz") return send(res, 200, { ok: true, lastPriceTs: d.feed.lastUpdateTs });

      if (req.method === "GET" && url.pathname === "/api/state") {
        if (role === "public" && !readLimit.allow(ip)) return send(res, 429, { error: "too many requests" });
        return send(res, 200, snapshotState(d, role));
      }
      // Older desk rounds, for "Load older rounds": events from rounds before `before`, up to `rounds` rounds.
      if (req.method === "GET" && url.pathname === "/api/history") {
        if (role === "public" && !readLimit.allow(ip)) return send(res, 429, { error: "too many requests" });
        const before = Number(url.searchParams.get("before")) || Infinity;
        const want = Math.min(200, Math.max(1, Number(url.searchParams.get("rounds")) || 100));
        const older = d.desk.events.filter((e) => (e.round ?? 0) < before);
        const rounds = [...new Set(older.map((e) => e.round ?? 0))].sort((a, b) => b - a).slice(0, want);
        const keep = new Set(rounds);
        const events = older.filter((e) => keep.has(e.round ?? 0));
        const oldest = rounds.length ? Math.min(...rounds) : 0;
        return send(res, 200, { events, more: d.desk.events.some((e) => (e.round ?? 0) < oldest) });
      }
      if (req.method === "GET" && url.pathname === "/api/events") {
        const mine = perIp.get(ip) ?? 0;
        if (clients.size >= MAX_STREAMS || mine >= MAX_STREAMS_PER_IP) return send(res, 429, { error: "too many live connections" });
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
        res.write(`event: state\ndata: ${JSON.stringify(snapshotState(d, role))}\n\n`);
        clients.set(res, ip);
        perIp.set(ip, mine + 1);
        req.on("close", () => {
          clients.delete(res);
          const n = (perIp.get(ip) ?? 1) - 1;
          if (n <= 0) perIp.delete(ip);
          else perIp.set(ip, n);
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/chat") {
        if (role === "public" && !chatLimit.allow(ip)) return send(res, 429, { reply: `Slow down a little: ${chatMax} messages a minute. / 잠시 후 다시 시도하세요.` });
        const body = JSON.parse(await readBody(req)) as { text?: string };
        const text = String(body.text ?? "").replace(/[\u0000-\u001f]/g, " ").slice(0, 300);
        if (!text.trim()) return send(res, 400, { error: "empty message" });
        const reply = await handleChat(text, d, role === "admin" ? "owner" : `visitor:${ip}`, role);
        broadcast("tick", null);
        return send(res, 200, { reply });
      }
      if (req.method === "POST" && url.pathname === "/api/kill") {
        if (role !== "admin") return send(res, 403, { error: "only the desk owner can use the kill switch" });
        const reply = await handleChat("kill", d, "owner-button", "admin");
        broadcast("tick", null);
        return send(res, 200, { reply });
      }
      return send(res, 404, { error: "not found" });
    } catch (err) {
      const status = (err as { status?: number }).status ?? (err instanceof SyntaxError ? 400 : 500);
      return send(res, status, { error: status === 500 ? "internal error" : (err as Error).message });
    }
  });

  // Slow or stuck clients cannot hold sockets forever (live streams are exempt: they are capped above).
  server.headersTimeout = 15_000;
  server.requestTimeout = 120_000;

  function broadcast(type: string, data: unknown): void {
    const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of clients.keys()) c.write(msg);
  }

  // Keep proxies from closing idle streams.
  setInterval(() => {
    for (const c of clients.keys()) c.write(": ping\n\n");
  }, 25_000).unref();

  server.listen(d.config.port, d.config.host);
  return Object.assign(server, { broadcast });
}
