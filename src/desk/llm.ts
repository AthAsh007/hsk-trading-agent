import type { LlmClient } from "../types";

/** Pull a JSON object out of a model reply, tolerating code fences or text around it. */
export function extractJson(text: string): unknown {
  const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  try {
    return JSON.parse(t);
  } catch {
    const a = t.indexOf("{");
    const b = t.lastIndexOf("}");
    if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
    throw new Error("model reply had no JSON object");
  }
}

/** OpenRouter chat completions (OpenAI-compatible). One retry, then the caller treats it as "hold". */
export class OpenRouterClient implements LlmClient {
  readonly enabled: boolean;

  constructor(
    private apiKey: string | undefined,
    private defaultModel: string,
    private appTitle = "HSK Trading Desk",
    private timeoutMs = 25_000,
  ) {
    this.enabled = !!apiKey;
  }

  async json(system: string, user: string, model?: string): Promise<unknown> {
    if (!this.apiKey) throw new Error("no OpenRouter key");
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json", "X-Title": this.appTitle },
          body: JSON.stringify({
            model: model ?? this.defaultModel,
            temperature: 0.2,
            max_tokens: 500,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: system },
              { role: "user", content: user },
            ],
          }),
        });
        if (r.status === 429 || r.status >= 500) throw new Error(`OpenRouter ${r.status}`);
        if (!r.ok) {
          // 4xx other than 429 will not get better on retry. Never echo headers (they hold the key).
          const body = (await r.text()).slice(0, 200);
          throw Object.assign(new Error(`OpenRouter ${r.status}: ${body}`), { final: true });
        }
        const j = (await r.json()) as { choices?: { message?: { content?: string } }[] };
        const content = j.choices?.[0]?.message?.content;
        if (!content) throw new Error("empty reply");
        return extractJson(content);
      } catch (err) {
        lastErr = err;
        if ((err as { final?: boolean }).final) break;
        if (attempt === 0) await new Promise((res) => setTimeout(res, 2_000));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }
}
