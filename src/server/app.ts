import express, { type NextFunction, type Request, type Response } from "express";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Db } from "./db.ts";
import { config } from "./config.ts";
import { AppError } from "./errors.ts";
import * as auth from "./auth.ts";
import { getMenu, searchRestaurants } from "./domain/catalog.ts";
import { addToCart, clearCart, viewCart } from "./domain/cart.ts";
import { cancelOrder, listOrders, orderBus, placeOrder, previewOrder, trackOrder, type OrderView } from "./domain/orders.ts";
import { mcpRouter } from "./mcp/http.ts";
import { runTurn } from "./genie/agent.ts";

/** Small in-memory limiter: at most `max` requests per minute per key. */
function rateLimit(max: number, key: (req: Request, res: Response) => string) {
  const hits = new Map<string, number[]>();
  setInterval(() => { for (const [k, t] of hits) if (t.at(-1)! < Date.now() - 60_000) hits.delete(k); }, 60_000).unref();
  return (req: Request, res: Response, next: NextFunction) => {
    const k = key(req, res), now = Date.now();
    const recent = (hits.get(k) ?? []).filter((t) => t > now - 60_000);
    if (recent.length >= max) throw new AppError("RATE_LIMITED", "Too many requests. Wait a minute and try again.", 429);
    hits.set(k, [...recent, now]);
    next();
  };
}
const byIp = (req: Request) => req.ip ?? "?";
const byUser = (_: Request, res: Response) => res.locals.user.id;

function openStream(res: Response) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
  res.on("close", () => clearInterval(ping));
  return (data: unknown) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`); };
}

const num = z.coerce.number().optional();
const flag = z.enum(["true", "false"]).transform((v) => v === "true").optional();
const searchQuery = z.object({
  query: z.string().max(100).optional(), cuisine: z.string().optional(), veg_only: flag, include_closed: flag,
  max_price: num, min_rating: num, max_eta_minutes: num, min_spice: num, max_spice: num,
  sort: z.enum(["rating", "price", "eta"]).optional(), limit: z.coerce.number().int().min(1).max(50).optional(),
});
const cartBody = z.object({ dish_id: z.string(), quantity: z.number().int().min(0).max(50).optional(), mode: z.enum(["add", "set"]).optional(), replace_cart: z.boolean().optional() });

export function createApp(db: Db) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "200kb" }));
  const user = auth.requireUser(db, { allowCookie: true });

  app.get("/healthz", async (_q, res) => { await db.query("select 1"); res.json({ ok: true, genie: config.llm.options.length > 0 }); });

  // ---- MCP server and the organisers' test-token contract ----
  app.use("/mcp", mcpRouter(db));
  app.post("/api/eval/token", rateLimit(120, byIp), async (req, res) => {
    const { user: u, token } = await auth.createEvalUser(db, auth.evalProfileInput.parse(req.body ?? {}));
    res.json({ token, user_id: u.id });
  });

  // ---- accounts ----
  const startSession = async (res: Response, id: string) => auth.setSessionCookie(res, await auth.createToken(db, id, "web", 7), config.secureCookies);
  app.post("/api/auth/signup", rateLimit(20, byIp), async (req, res) => {
    const u = await auth.signup(db, auth.signupInput.parse(req.body));
    await startSession(res, u.id);
    res.status(201).json(u);
  });
  app.post("/api/auth/login", rateLimit(20, byIp), async (req, res) => {
    const b = z.object({ email: z.string(), password: z.string() }).parse(req.body);
    const u = await auth.login(db, b.email, b.password);
    await startSession(res, u.id);
    res.json(u);
  });
  app.post("/api/auth/logout", async (req, res) => {
    const t = auth.readToken(req, true);
    if (t) await auth.revokeToken(db, t);
    auth.clearSessionCookie(res);
    res.json({ ok: true });
  });
  app.get("/api/me", user, (_q, res) => { res.json(res.locals.user); });
  app.put("/api/me", user, async (req, res) => { res.json(await auth.updateProfile(db, res.locals.user.id, auth.profileInput.parse(req.body))); });
  app.post("/api/mcp-token", user, rateLimit(10, byUser), async (_q, res) => { res.json({ token: await auth.createToken(db, res.locals.user.id, "mcp", 90) }); });

  // ---- commerce ----
  app.get("/api/restaurants", user, async (req, res) => { res.json(await searchRestaurants(db, res.locals.user, searchQuery.parse(req.query))); });
  app.get("/api/restaurants/:id/menu", user, async (req, res) => { res.json(await getMenu(db, res.locals.user, String(req.params.id))); });
  app.get("/api/cart", user, async (_q, res) => { res.json(await viewCart(db, res.locals.user)); });
  app.post("/api/cart/items", user, async (req, res) => { res.json(await addToCart(db, res.locals.user, cartBody.parse(req.body))); });
  app.delete("/api/cart", user, async (_q, res) => { res.json(await clearCart(db, res.locals.user)); });
  app.post("/api/orders/preview", user, async (req, res) => { res.json(await previewOrder(db, res.locals.user, z.object({ max_total: z.number().positive().optional() }).parse(req.body ?? {}))); });
  app.post("/api/orders", user, async (req, res) => { res.status(201).json(await placeOrder(db, res.locals.user, z.object({ confirmation_id: z.string() }).parse(req.body).confirmation_id)); });
  app.get("/api/orders", user, async (_q, res) => { res.json(await listOrders(db, res.locals.user.id)); });
  app.get("/api/orders/stream", user, (_q, res) => { // live tracking (G3)
    const send = openStream(res);
    const me = res.locals.user.id;
    const onChange = (userId: string, order: OrderView) => { if (userId === me) send(order); };
    orderBus.on("change", onChange);
    res.on("close", () => orderBus.off("change", onChange));
  });
  app.get("/api/orders/:id", user, async (req, res) => { res.json(await trackOrder(db, res.locals.user, String(req.params.id))); });
  app.post("/api/orders/:id/cancel", user, async (req, res) => { res.json(await cancelOrder(db, res.locals.user, String(req.params.id))); });

  // ---- Genie ----
  const busy = new Set<string>();
  app.post("/api/chat", user, rateLimit(30, byUser), async (req, res) => {
    const b = z.object({ chat_id: z.string().min(1).max(64), message: z.string().trim().min(1).max(1000) }).parse(req.body);
    const me = res.locals.user;
    if (busy.has(me.id)) throw new AppError("BUSY", "Genie is still answering your last message.", 409);
    busy.add(me.id);
    const send = openStream(res);
    try {
      await runTurn(db, me, b.chat_id, b.message, send);
    } catch (e) {
      if (!(e instanceof AppError)) console.error(e);
      send({ type: "error", message: e instanceof AppError ? e.message : "Something went wrong. Please try again." });
    } finally {
      busy.delete(me.id);
      res.end();
    }
  });

  app.use("/api", (_q, _s) => { throw new AppError("NOT_FOUND", "No such endpoint", 404); });

  // ---- website ----
  const dist = fileURLToPath(new URL("../../dist", import.meta.url));
  if (existsSync(dist)) {
    app.use(express.static(dist));
    app.get("/{*path}", (_q, res) => { res.sendFile("index.html", { root: dist }); });
  }

  app.use((e: any, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(e);
    if (e instanceof AppError) res.status(e.status).json({ error: { code: e.code, message: e.message, ...e.details } });
    else if (e instanceof z.ZodError) res.status(400).json({ error: { code: "INVALID_INPUT", message: e.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") } });
    else if (e?.type === "entity.parse.failed") res.status(400).json({ error: { code: "INVALID_JSON", message: "The request body is not valid JSON." } });
    else { console.error(e); res.status(500).json({ error: { code: "INTERNAL", message: "Something went wrong." } }); }
  });
  return app;
}
