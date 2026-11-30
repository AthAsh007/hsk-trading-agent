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
const client = (models: string[]) => new ChatClient({ provider: "tenzro", baseUrl: "https://api.tenzro.xyz/v1", apiKey: "tzl_test", models, jsonMode: false });

test("no capacity on the first free model: the next one answers", async () => {
  const f = fake({ a: [503, { error: { code: "no_capacity", message: "not serving right now" } }], b: ok('{"x":1}') });
  const c = client(["a", "b"]);
  assert.deepEqual(await c.json("s", "u"), { x: 1 });
  assert.deepEqual(f.asked, ["a", "b"]);
  assert.equal(c.lastModel, "b");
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

test("config: Tenzro is the default provider with the free model chain", () => {
  const c = loadConfig({ TENZRO_API_KEY: "tzl_x" });
  assert.equal(c.llm.provider, "tenzro");
  assert.deepEqual(c.llm.models, ["qwen3.8-27b", "qwen3.5-4b"]);
  assert.equal(c.llm.jsonMode, false);
  const o = loadConfig({ LLM_PROVIDER: "openrouter", OPENROUTER_API_KEY: "k" });
  assert.equal(o.llm.models.at(-1), "openrouter/free");
});
