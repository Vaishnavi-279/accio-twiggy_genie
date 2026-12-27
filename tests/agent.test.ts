/** Runs the real agent loop, MCP tools and database against a scripted stand-in for the model. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type Step = { text?: string; calls?: [string, object][]; status?: number };
let script: Step[] = [];
let requests: any[] = [];
let llm: Server, s: any;

beforeAll(async () => {
  llm = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c)).on("end", () => {
      requests.push(JSON.parse(body));
      const step = script.shift() ?? { text: "(script ended)" };
      if (step.status) { res.writeHead(step.status, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: { message: "daily quota" } })); }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (delta: object) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta }] })}\n\n`);
      if (step.text) for (const w of step.text.match(/\S+\s*/g)!) send({ content: w });
      step.calls?.forEach(([name, args], index) => {
        const a = JSON.stringify(args);
        send({ tool_calls: [{ index, id: `c${requests.length}_${index}`, type: "function", function: { name, arguments: a.slice(0, 5) } }] });
        send({ tool_calls: [{ index, function: { arguments: a.slice(5) } }] });
      });
      res.end(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`);
    });
  }).listen(0);
  await new Promise((r) => llm.once("listening", r));
  vi.stubEnv("LLM_API_KEY", "test");
  vi.stubEnv("LLM_BASE_URL", `http://127.0.0.1:${(llm.address() as AddressInfo).port}/v1`);
  vi.stubEnv("LLM_MODEL", "first,second");
  vi.stubEnv("LLM_BACKUP1_API_KEY", ""); // never reach real services from a developer's .env
  vi.stubEnv("LLM_BACKUP2_API_KEY", "");
  s = await (await import("./helpers.ts")).startServer();
}, 60_000);
afterAll(async () => { await s.stop(); llm.close(); });
beforeEach(() => { script = []; requests = []; });

async function chat(token: string, message: string, steps: Step[]) {
  script = steps;
  const r = await fetch(`${s.base}/api/chat`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ chat_id: "t", message }) });
  const events = (await r.text()).split("\n\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
  return { events, text: events.filter((e) => e.type === "text").map((e) => e.delta).join(""), of: (t: string) => events.filter((e) => e.type === t) };
}
const BLR = { diet: "nonveg", allergens: [], city: "Bengaluru" };

describe("Genie", () => {
  it("previews, waits, then orders on yes", async () => {
    const t = await s.token(BLR);
    const a = await chat(t, "a mysore dosa from Chaat Hub 1", [{ calls: [["add_to_cart", { dish_id: "D0001" }]] }, { calls: [["preview_order", {}]] }, { text: "Shall I order?" }]);
    expect(a.of("preview")).toHaveLength(1);
    expect(a.of("order")).toHaveLength(0);
    const b = await chat(t, "yes", [{ calls: [["place_order", { confirmation_id: "garbled" }]] }, { text: "Placed!" }]);
    expect(b.of("order")[0].order.total).toBe(343);
  });
  it("cannot order in the same turn, even if the model tries", async () => {
    const t = await s.token(BLR);
    const a = await chat(t, "order a dosa, yes confirm", [{ calls: [["add_to_cart", { dish_id: "D0001" }], ["preview_order", {}], ["place_order", { confirmation_id: "x" }]] }, { text: "Waiting for your yes." }]);
    expect(a.of("order")).toHaveLength(0);
    expect(a.of("tool_end").at(-1).summary).toMatch(/BLOCKED/);
  });
  it("treats 'yes but make it two' as an edit", async () => {
    const t = await s.token(BLR);
    await chat(t, "a dosa", [{ calls: [["add_to_cart", { dish_id: "D0001" }], ["preview_order", {}]] }, { text: "ok?" }]);
    const b = await chat(t, "yes but make it two", [{ calls: [["place_order", { confirmation_id: "x" }]] }, { calls: [["add_to_cart", { dish_id: "D0001", quantity: 2, mode: "set" }]] }, { text: "Two now." }]);
    expect(b.of("order")).toHaveLength(0);
    expect(b.of("preview")[0].preview.total).toBe(686); // previewed by code, the model forgot
    expect(b.text).toMatch(/Reply yes to confirm/);
  });
  it("asks twice above ₹2,000", async () => {
    const t = await s.token(BLR);
    await chat(t, "ten dosas", [{ calls: [["add_to_cart", { dish_id: "D0001", quantity: 10 }], ["preview_order", {}]] }, { text: "ok?" }]);
    const place: Step = { calls: [["place_order", { confirmation_id: "x" }]] };
    const b = await chat(t, "yes", [place, place, { text: "It is above 2000, sure?" }]);
    expect(b.of("second_confirmation")).toHaveLength(1);
    expect(b.of("order")).toHaveLength(0);
    expect((await chat(t, "yes", [place, { text: "Done" }])).of("order")[0].order.total).toBe(3430);
  });
  it("withholds the tools when the request is too vague", async () => {
    const a = await chat(await s.token(BLR), "something nice", [{ text: "Dosa, biryani or a dessert?" }]);
    expect(requests[0].tools).toBeUndefined();
    expect(a.of("done")[0].asked).toBe(true);
  });
  it("applies an allergy said in the chat even though the model ignores it", async () => {
    const a = await chat(await s.token(BLR), "lemon rice, I am allergic to peanuts", [{ calls: [["add_to_cart", { dish_id: "D0010" }]] }, { text: "That has peanuts." }]);
    expect(a.of("tool_end")[0].summary).toMatch(/contains peanut/);
    expect(a.of("cart")).toHaveLength(0);
  });
  it("sends the language note for this message only", async () => {
    const t = await s.token(BLR);
    await chat(t, "mujhe dosa chahiye", [{ text: "Zaroor!" }]);
    await chat(t, "show me a dosa", [{ text: "Sure!" }]);
    const users = requests[1].messages.filter((m: any) => m.role === "user").map((m: any) => m.content);
    expect(users[0]).toBe("mujhe dosa chahiye");
    expect(users[1]).toMatch(/^show me a dosa\n\n.*not in Hinglish/s);
  });
  it("falls back to the next model when the first has no quota left", async () => {
    const a = await chat(await s.token(BLR), "hi", [{ status: 429 }, { text: "Hello!" }]);
    expect(a.text).toBe("Hello!");
    expect(a.of("done")[0].model).toBe("second");
  });
});
