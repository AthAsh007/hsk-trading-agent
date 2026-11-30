import type { LlmClient } from "../types";

/** Pull a JSON object out of a model reply, tolerating code fences, reasoning text or prose around it. */
export function extractJson(text: string): unknown {
  const t = text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/, "");
  try {
    return JSON.parse(t);
  } catch {
    const a = t.indexOf("{");
    const b = t.lastIndexOf("}");
    if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
    throw new Error("model reply had no JSON object");
  }
}

/** One model at one provider. All providers speak the OpenAI chat completions format. */
export interface Route {
  provider: string; // "openrouter" | "tenzro" | ...
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Send response_format=json_object. Tenzro rejects it, so it is off there. */
  jsonMode: boolean;
}

/**
 * Chat client with a fallback chain across providers and models, e.g.
 * OpenRouter free models -> Tenzro Qwen. A route with no capacity, no credits or a rate limit
 * is skipped for 5 minutes. If every route fails, it throws and the desk uses its rule-based seats.
 */
export class ChatClient implements LlmClient {
  readonly enabled: boolean;
  /** "provider/model" that answered the last successful call. */
  lastModel?: string;
  private benched = new Map<string, number>();

  constructor(readonly routes: Route[], readonly appTitle?: string, readonly timeoutMs = 45_000) {
    this.enabled = routes.length > 0;
  }

  get label(): string {
    return this.routes.map((r) => `${r.provider}:${r.model}`).join(" > ");
  }

  private key(r: Route): string {
    return `${r.provider}:${r.model}`;
  }

  /** `model` (optional) moves matching routes to the front, e.g. a preferred risk-officer model. */
  async json(system: string, user: string, model?: string): Promise<unknown> {
    if (!this.routes.length) throw new Error("no LLM configured");
    const now = Date.now();
    const order = model ? [...this.routes.filter((r) => r.model === model), ...this.routes.filter((r) => r.model !== model)] : this.routes;
    const ready = order.filter((r) => (this.benched.get(this.key(r)) ?? 0) <= now);
    const tryList = ready.length ? ready : order; // everything benched: try anyway
    const errors: string[] = [];
    const badKeys = new Set<string>();
    for (const r of tryList) {
      if (badKeys.has(r.provider)) continue;
      try {
        const out = await this.call(r, system, user);
        this.lastModel = this.key(r);
        this.benched.delete(this.key(r));
        return out;
      } catch (err) {
        const e = err as Error & { status?: number; bench?: boolean };
        errors.push(`${this.key(r)}: ${e.message}`);
        if (e.bench) this.benched.set(this.key(r), Date.now() + 5 * 60_000);
        // A rejected key fails the same way for every model at that provider: skip the rest of them.
        if (e.status === 401 || e.status === 403) badKeys.add(r.provider);
      }
    }
    throw new Error(errors.join("; ").slice(0, 400));
  }

  private async call(r: Route, system: string, user: string): Promise<unknown> {
    const res = await fetch(`${r.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        Authorization: `Bearer ${r.apiKey}`,
        "Content-Type": "application/json",
        ...(this.appTitle ? { "X-Title": this.appTitle } : {}),
      },
      body: JSON.stringify({
        model: r.model,
        temperature: 0.2,
        max_tokens: 800,
        ...(r.jsonMode ? { response_format: { type: "json_object" } } : {}),
        messages: [
          { role: "system", content: `${system}\nAnswer with the JSON object only. No markdown, no text before or after it.` },
          { role: "user", content: user },
        ],
      }),
    });
    const text = await res.text();
    // Some providers (OpenRouter) report upstream failures inside a 200 body.
    let j: { choices?: { message?: { content?: string | null } }[]; error?: { code?: number | string; message?: string } } = {};
    try {
      j = JSON.parse(text);
    } catch {
      // non-JSON body, handled below
    }
    const status = !res.ok ? res.status : typeof j.error?.code === "number" ? j.error.code : j.error ? 500 : 200;
    if (status !== 200) {
      // Never echo request headers: they hold the key.
      const body = (j.error?.message ?? text).slice(0, 200);
      const noCredit = status === 402 || /credit|insufficient|balance|quota/i.test(body);
      const noCapacity = status === 503 || status === 429 || /no_capacity|not serving|rate.?limit/i.test(text);
      throw Object.assign(new Error(`${status} ${noCredit ? "no credits" : noCapacity ? "busy or rate limited" : body}`), { status, bench: noCredit || noCapacity });
    }
    const content = j.choices?.[0]?.message?.content;
    if (!content) throw Object.assign(new Error("empty reply"), { bench: true });
    return extractJson(content);
  }
}
