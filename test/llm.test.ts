import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ChatClient } from "../src/desk/llm";
import { loadConfig } from "../src/config";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Fake fetch: each model name maps to a status + body. Records the models asked, in order. */
function fake(byModel: Record<string, [number, unknown]>) {
  const asked: string[] = [];
  const bodies: any[] = [];
  globalThis.fetch = (async (_url: string, init: { body: string }) => {
    const b = JSON.parse(init.body);
    asked.push(b.model);
    bodies.push(b);
    const [status, body] = byModel[b.model] ?? [500, { error: "unknown model" }];
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as any;
  return { asked, bodies };
}
const ok = (content: string): [number, unknown] => [200, { choices: [{ message: { content } }] }];
const route = (provider: string, model: string) => ({ provider, baseUrl: provider === "tenzro" ? "https://api.tenzro.xyz/v1" : "https://openrouter.ai/api/v1", apiKey: "k", model, jsonMode: provider !== "tenzro" });
const client = (models: string[]) => new ChatClient(models.map((m) => route("tenzro", m)));

test("no capacity on the first free model: the next one answers", async () => {
  const f = fake({ a: [503, { error: { code: "no_capacity", message: "not serving right now" } }], b: ok('{"x":1}') });
  const c = client(["a", "b"]);
  assert.deepEqual(await c.json("s", "u"), { x: 1 });
  assert.deepEqual(f.asked, ["a", "b"]);
  assert.equal(c.lastModel, "tenzro:b");
  // "a" is benched for a while: the next call goes straight to "b".
  await c.json("s", "u");
  assert.deepEqual(f.asked, ["a", "b", "b"]);
});

test("no credits: falls through to the next model", async () => {
  const f = fake({ paid: [402, { error: { message: "Insufficient credits" } }], free: ok('{"y":2}') });
  assert.deepEqual(await client(["paid", "free"]).json("s", "u"), { y: 2 });
  assert.deepEqual(f.asked, ["paid", "free"]);
});

test("a bad key stops the chain (other models would fail the same way)", async () => {
  const f = fake({ a: [401, { error: { code: "invalid_api_key" } }], b: ok("{}") });
  await assert.rejects(client(["a", "b"]).json("s", "u"), /401/);
  assert.deepEqual(f.asked, ["a"]);
});

test("every model failing throws, so the desk can use its rules", async () => {
  fake({ a: [503, "busy"], b: [500, "boom"] });
  await assert.rejects(client(["a", "b"]).json("s", "u"));
});

test("Tenzro gets no response_format (it rejects it); JSON is pulled out of plain text", async () => {
  const f = fake({ q: ok('<think>hmm</think>\nHere you go: {"action":"hold"}') });
  assert.deepEqual(await client(["q"]).json("s", "u"), { action: "hold" });
  assert.equal(f.bodies[0].response_format, undefined);
});

test("config: OpenRouter free models first, then Tenzro; a provider without a key is skipped", () => {
  const both = loadConfig({ OPENROUTER_API_KEY: "sk-or-x", TENZRO_API_KEY: "tzl_x" }).llmRoutes;
  assert.deepEqual(both.map((r) => r.provider), ["openrouter", "openrouter", "openrouter", "tenzro", "tenzro"]);
  assert.ok(both.filter((r) => r.provider === "openrouter").every((r) => r.model === "openrouter/free" || r.model.endsWith(":free")), "default OpenRouter models are all free");
  assert.equal(both.find((r) => r.provider === "tenzro")!.jsonMode, false);
  assert.deepEqual(loadConfig({ TENZRO_API_KEY: "tzl_x" }).llmRoutes.map((r) => r.model), ["qwen3.8-27b", "qwen3.5-4b"]);
  assert.equal(loadConfig({}).llmRoutes.length, 0);
  assert.equal(loadConfig({ OPENROUTER_API_KEY: "k", TENZRO_API_KEY: "t", LLM_ORDER: "tenzro,openrouter" }).llmRoutes[0].provider, "tenzro");
});

test("config: public dashboard is allowed, but an owner token must be long", () => {
  assert.doesNotThrow(() => loadConfig({ HOST: "0.0.0.0" }));
  assert.throws(() => loadConfig({ HOST: "0.0.0.0", DASHBOARD_TOKEN: "short" }), /DASHBOARD_TOKEN/);
  assert.doesNotThrow(() => loadConfig({ HOST: "0.0.0.0", DASHBOARD_TOKEN: "x".repeat(32) }));
  assert.doesNotThrow(() => loadConfig({ HOST: "127.0.0.1" }));
});

test("config refuses paid OpenRouter models", () => {
  assert.throws(() => loadConfig({ OPENROUTER_API_KEY: "k", OPENROUTER_MODELS: "openai/gpt-4o-mini,openrouter/free" }), /free models/);
  assert.doesNotThrow(() => loadConfig({ OPENROUTER_API_KEY: "k", OPENROUTER_MODELS: "google/gemma-4-31b-it:free,openrouter/free" }));
});

test("OpenRouter rate-limited (429 inside a 200 body) and then rejected key: Tenzro answers", async () => {
  const seen: string[] = [];
  globalThis.fetch = (async (url: string, init: { body: string }) => {
    const m = JSON.parse(init.body).model;
    seen.push(m);
    if (url.includes("openrouter") && m === "free-a") return new Response(JSON.stringify({ error: { code: 429, message: "temporarily rate-limited upstream" } }), { status: 200 });
    if (url.includes("openrouter")) return new Response(JSON.stringify({ error: { code: 401, message: "bad key" } }), { status: 401 });
    return new Response(JSON.stringify({ choices: [{ message: { content: "{\"ok\":true}" } }] }), { status: 200 });
  }) as any;
  const c = new ChatClient([route("openrouter", "free-a"), route("openrouter", "free-b"), route("openrouter", "free-c"), route("tenzro", "qwen")]);
  assert.deepEqual(await c.json("s", "u"), { ok: true });
  assert.deepEqual(seen, ["free-a", "free-b", "qwen"]); // free-c skipped after the 401
  assert.equal(c.lastModel, "tenzro:qwen");
});
