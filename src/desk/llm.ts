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

export interface LlmOptions {
  provider: string; // label for logs and the dashboard
  baseUrl: string; // OpenAI-compatible, e.g. https://api.tenzro.xyz/v1
  apiKey?: string;
  /** Tried in order. When one has no capacity, no credits, or fails, the next one is used. */
  models: string[];
  /** Send response_format=json_object. Tenzro does not support it yet, so it is off there. */
  jsonMode: boolean;
  appTitle?: string;
  timeoutMs?: number;
}

/**
 * OpenAI-compatible chat client with a model fallback chain (Tenzro or OpenRouter).
 * If every model fails, it throws, and the desk falls back to its rule-based seats for that round.
 */
export class ChatClient implements LlmClient {
  readonly enabled: boolean;
  /** The model that answered the last successful call. */
  lastModel?: string;
  /** Models that recently said "no capacity" or "no credits": skipped until this time. */
  private benched = new Map<string, number>();

  constructor(readonly o: LlmOptions) {
    this.enabled = !!o.apiKey && o.models.length > 0;
  }

  get label(): string {
    return `${this.o.provider}: ${this.o.models.join(" > ")}`;
  }

  async json(system: string, user: string, model?: string): Promise<unknown> {
    if (!this.o.apiKey) throw new Error("no LLM API key");
    const now = Date.now();
    const order = [...new Set([...(model ? [model] : []), ...this.o.models])];
    const ready = order.filter((m) => (this.benched.get(m) ?? 0) <= now);
    const tryList = ready.length ? ready : order; // all benched: try them anyway
    const errors: string[] = [];
    for (const m of tryList) {
      try {
        const out = await this.call(m, system, user);
        this.lastModel = m;
        this.benched.delete(m);
        return out;
      } catch (err) {
        const e = err as Error & { status?: number; bench?: boolean };
        errors.push(`${m}: ${e.message}`);
        // No capacity / no credits / rate limited: skip this model for 5 minutes.
        if (e.bench) this.benched.set(m, Date.now() + 5 * 60_000);
        if (e.status === 401 || e.status === 403) break; // bad key: other models will fail the same way
      }
    }
    throw new Error(errors.join("; ").slice(0, 400));
  }

  private async call(model: string, system: string, user: string): Promise<unknown> {
    const r = await fetch(`${this.o.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      signal: AbortSignal.timeout(this.o.timeoutMs ?? 45_000),
      headers: {
        Authorization: `Bearer ${this.o.apiKey}`,
        "Content-Type": "application/json",
        ...(this.o.appTitle ? { "X-Title": this.o.appTitle } : {}),
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        max_tokens: 800,
        ...(this.o.jsonMode ? { response_format: { type: "json_object" } } : {}),
        messages: [
          { role: "system", content: `${system}\nAnswer with the JSON object only. No markdown, no text before or after it.` },
          { role: "user", content: user },
        ],
      }),
    });
    if (!r.ok) {
      // Never echo request headers: they hold the key.
      const body = (await r.text()).slice(0, 300);
      const noCredit = r.status === 402 || /credit|insufficient|balance|quota/i.test(body);
      const noCapacity = r.status === 503 || r.status === 429 || /no_capacity|not serving|rate/i.test(body);
      throw Object.assign(new Error(`${r.status} ${noCredit ? "no credits" : noCapacity ? "no capacity" : body}`), { status: r.status, bench: noCredit || noCapacity });
    }
    const j = (await r.json()) as { choices?: { message?: { content?: string } }[] };
    const content = j.choices?.[0]?.message?.content;
    if (!content) throw new Error("empty reply");
    return extractJson(content);
  }
}
