// Telegram front end (Korean and English). Same commands as the dashboard chat.
// Only chat ids listed in TELEGRAM_ALLOWED_CHAT_IDS can use it; others are told their id and refused.
import type { ChatDeps, Lang } from "../server/chat";
import { detectLang, handleChat } from "../server/chat";
import type { DeskEvent } from "../types";

interface Update {
  update_id: number;
  message?: { chat: { id: number }; text?: string };
}

export class TelegramBot {
  private offset = 0;
  private running = false;
  private lang = new Map<string, Lang>();

  constructor(private token: string, private allowed: string[], private deps: ChatDeps) {}

  private async api<T>(method: string, body: unknown, timeoutMs = 40_000): Promise<T> {
    const r = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = (await r.json()) as { ok: boolean; result: T; description?: string };
    if (!j.ok) throw new Error(`telegram ${method}: ${j.description ?? r.status}`);
    return j.result;
  }

  async send(chatId: string, text: string): Promise<void> {
    await this.api("sendMessage", { chat_id: chatId, text: text.slice(0, 4000), disable_web_page_preview: true }, 15_000).catch(() => undefined);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      while (this.running) {
        try {
          const ups = await this.api<Update[]>("getUpdates", { offset: this.offset, timeout: 30, allowed_updates: ["message"] });
          for (const u of ups) {
            this.offset = u.update_id + 1;
            const chatId = String(u.message?.chat.id ?? "");
            const text = u.message?.text?.trim();
            if (!chatId || !text) continue;
            if (!this.allowed.includes(chatId)) {
              await this.send(chatId, `Not authorized. Add ${chatId} to TELEGRAM_ALLOWED_CHAT_IDS. / 권한 없음: ${chatId} 를 TELEGRAM_ALLOWED_CHAT_IDS 에 추가하세요.`);
              continue;
            }
            this.lang.set(chatId, text === "/start" ? this.lang.get(chatId) ?? "en" : detectLang(text));
            const msg = text === "/start" ? "help" : text;
            const reply = await handleChat(msg, this.deps, `telegram:${chatId}`);
            await this.send(chatId, reply);
          }
        } catch {
          // Network hiccup or timeout: wait, then poll again. Never spin.
          await new Promise((r) => setTimeout(r, 5_000));
        }
      }
    };
    void loop();
  }

  stop(): void {
    this.running = false;
  }

  /** Push the events worth a phone notification: fills, blocks by the engine, vetoes, errors. */
  notify(e: DeskEvent, quoteSymbol: string): void {
    for (const id of this.allowed) {
      const ko = this.lang.get(id) === "ko";
      let text: string | undefined;
      if (e.type === "fill") {
        const f = e.fill;
        text = ko
          ? `체결: ${f.side === "buy" ? "매수" : "매도"} ${f.baseQty.toPrecision(5)} ${f.marketId} @ ${f.price.toPrecision(6)} (${f.quoteQty.toFixed(2)} ${quoteSymbol})${f.txHash ? `\ntx ${f.txHash}` : ""}`
          : `Filled: ${f.side} ${f.baseQty.toPrecision(5)} ${f.marketId} @ ${f.price.toPrecision(6)} (${f.quoteQty.toFixed(2)} ${quoteSymbol})${f.txHash ? `\ntx ${f.txHash}` : ""}`;
      } else if (e.type === "blocked") {
        text = ko ? `차단 (${e.check.rule}): ${e.check.reason}` : `Blocked by ${e.check.rule}: ${e.check.reason}`;
      } else if (e.type === "review" && e.review.verdict === "veto") {
        text = ko ? `리스크 담당 거부: ${e.review.reason}` : `Risk officer veto: ${e.review.reason}`;
      } else if (e.type === "error") {
        text = ko ? `오류: ${e.message}` : `Error: ${e.message}`;
      }
      if (text) void this.send(id, text);
    }
  }
}
