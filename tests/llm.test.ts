/** Switching between the main model and the backups, against stand-in providers. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

type Mode = "ok" | "quota" | "silent" | "stall" | "badkey";
const modes: Record<string, Mode> = {};
let hits: string[] = [], bodies: Record<string, any> = {};
const servers: Server[] = [];

async function provider(name: string) {
  const s = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c)).on("end", () => {
      hits.push(name); bodies[name] = JSON.parse(body);
      const mode = modes[name];
      const fail = (code: number, message: string) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: { message } })); };
      if (mode === "quota") return fail(429, "Rate limit reached. Please try again in 50s.");
      if (mode === "badkey") return fail(401, "Invalid API key");
      if (mode === "silent") return;
      const chunk = (content: string) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content } }] })}\n\n`);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      chunk(`from ${name}`);
      if (mode !== "stall") res.end("data: [DONE]\n\n");
    });
  }).listen(0);
  servers.push(s);
  await new Promise((r) => s.once("listening", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`;
}

beforeAll(async () => {
  for (const [prefix, name] of [["LLM", "main"], ["LLM_BACKUP1", "backup1"], ["LLM_BACKUP2", "backup2"]]) {
    vi.stubEnv(`${prefix}_BASE_URL`, await provider(name));
    vi.stubEnv(`${prefix}_API_KEY`, "test");
    vi.stubEnv(`${prefix}_MODEL`, name);
  }
  vi.stubEnv("LLM_TIMEOUT_SECONDS", "0.3");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterAll(() => servers.forEach((s) => { s.closeAllConnections(); s.close(); }));
beforeEach(() => { vi.resetModules(); hits = []; bodies = {}; Object.assign(modes, { main: "ok", backup1: "ok", backup2: "ok" }); });

const load = () => import("../src/server/genie/llm.ts");
const ask = async (m: Awaited<ReturnType<typeof load>>, messages: any[] = [{ role: "user", content: "hi" }]) => m.callLlm(messages, [], () => {});

it("uses only the main model while it works", async () => {
  expect((await ask(await load())).model).toBe("main");
  expect(hits).toEqual(["main"]);
});
it.each(["quota", "silent", "badkey"] as Mode[])("moves to the first backup when the main model is: %s", async (mode) => {
  modes.main = mode;
  const m = await load();
  expect((await ask(m)).text).toBe("from backup1");
  await ask(m); // the main model is resting, so nobody waits for it again
  expect(hits).toEqual(["main", "backup1", "backup1"]);
});
it("uses the second backup when both others fail", async () => {
  modes.main = "silent"; modes.backup1 = "quota";
  expect((await ask(await load())).model).toBe("backup2");
});
it("reports an error when a started answer stalls, rather than repeating it", async () => {
  modes.main = "stall";
  await expect(ask(await load())).rejects.toThrow(/busy or unavailable/);
  expect(hits).toEqual(["main"]);
});
it("reports an error when every model fails", async () => {
  modes.main = modes.backup1 = modes.backup2 = "quota";
  await expect(ask(await load())).rejects.toThrow(/busy or unavailable/);
}, 10_000);
it("adapts tool calls when a chat moves between providers", async () => {
  const { adaptMessages } = await load();
  const call = { id: "a", type: "function", function: { name: "f", arguments: "{}" } };
  const signed = { ...call, extra_content: { google: { thought_signature: "s" } } };
  const calls = (c: any, google: boolean) => (adaptMessages([{ role: "assistant", content: null, tool_calls: [c] }], google)[0] as any).tool_calls[0];
  expect(calls(signed, false)).toEqual(call);
  expect(calls(signed, true)).toEqual(signed);
  expect(calls(call, true).extra_content.google.thought_signature).toBeTruthy();
});
