import { Router } from "express";
import cors from "cors";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Db } from "../db.ts";
import { requireUser } from "../auth.ts";
import { createMcpServer } from "./server.ts";

/**
 * Streamable HTTP in stateless mode: every request carries its own bearer token and gets its own server object.
 * Nothing to clean up, and no session id that could be tied to the wrong user.
 */
export function mcpRouter(db: Db) {
  const r = Router();
  // Any origin is fine here because this route accepts only a bearer token, never cookies.
  r.use(cors({ exposedHeaders: ["Mcp-Session-Id", "WWW-Authenticate"] }));
  r.post("/", requireUser(db, { allowCookie: false }), async (req, res) => {
    const server = createMcpServer(db, res.locals.user);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  r.all("/", (_req, res) => {
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed. Use POST." }, id: null });
  });
  return r;
}
