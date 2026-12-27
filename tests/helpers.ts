import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openDb } from "../src/server/db.ts";
import { createApp } from "../src/server/app.ts";

/** The real app on a random port with an in-memory Postgres. */
export async function startServer() {
  const db = await openDb({ url: process.env.TEST_DATABASE_URL ?? "", dir: "memory://" });
  const http = createApp(db).listen(0);
  await new Promise((r) => http.once("listening", r));
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

  const token = async (profile: object) => {
    const r = await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(profile) });
    return ((await r.json()) as { token: string }).token;
  };
  /** A real MCP client over Streamable HTTP, exactly as an outside assistant connects. */
  const connect = async (profile: object) => {
    const t = await token(profile);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${t}` } } }) as any);
    await client.listTools(); // makes the client check every result against the output schema
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r: any = await client.callTool({ name, arguments: args });
      return { ok: !r.isError, data: r.structuredContent, error: r.isError ? safeJson(r.content[0].text)?.error : undefined, raw: r.content[0].text as string };
    };
    return { token: t, client, call };
  };
  return { db, base, token, connect, stop: async () => { http.closeAllConnections(); http.close(); await db.close(); } };
}
const safeJson = (s: string) => { try { return JSON.parse(s); } catch { return undefined; } };
