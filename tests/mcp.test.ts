import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { startServer } from "./helpers.ts";
import { advanceOrders } from "../src/server/domain/orders.ts";

let s: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => { s = await startServer(); }, 60_000);
afterAll(() => s.stop());

const BLR = { diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 };
const post = (path: string, body: object, headers = {}) =>
  fetch(s.base + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("MCP server", () => {
  it("rejects missing and wrong tokens", async () => {
    const body = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const h = { Accept: "application/json, text/event-stream" };
    expect((await post("/mcp", body, h)).status).toBe(401);
    expect((await post("/mcp", body, { ...h, Authorization: "Bearer nope" })).status).toBe(401);
  });
  it("lists the eight tools with input and output schemas", async () => {
    const { client } = await s.connect(BLR);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order", "view_cart"]);
    expect(tools.every((t) => t.outputSchema)).toBe(true);
  });
  it("runs a whole order, and one confirmation works once", async () => {
    const { call } = await s.connect(BLR);
    expect((await call("get_menu", { restaurant_id: "R001" })).data.dishes).toHaveLength(25);
    expect((await call("add_to_cart", { dish_id: "D0001", quantity: 1 })).data.total).toBe(343);
    const p = await call("preview_order");
    const o = await call("place_order", { confirmation_id: p.data.confirmation_id });
    expect(o.data).toMatchObject({ status: "PLACED", total: 343 });
    expect((await call("place_order", { confirmation_id: p.data.confirmation_id })).error.code).toBe("CONFIRMATION_USED");
    expect((await call("view_cart")).data.items).toEqual([]);
    expect((await call("track_order")).data.order_id).toBe(o.data.order_id);
    expect((await call("cancel_order", { order_id: o.data.order_id })).data.status).toBe("CANCELLED");
    expect((await call("cancel_order", { order_id: o.data.order_id })).error.code).toBe("CANNOT_CANCEL");
  });
});

describe("confirmation id", () => {
  it("must exist, belong to the user, be fresh and match the cart", async () => {
    const a = await s.connect(BLR), b = await s.connect(BLR);
    expect((await a.call("place_order", { confirmation_id: "yes" })).error.code).toBe("CONFIRMATION_INVALID");
    await a.call("add_to_cart", { dish_id: "D0001" });
    await b.call("add_to_cart", { dish_id: "D0001" });
    const id = (await a.call("preview_order")).data.confirmation_id;
    expect((await b.call("place_order", { confirmation_id: id })).error.code).toBe("CONFIRMATION_INVALID");
    await a.call("add_to_cart", { dish_id: "D0001" });
    expect((await a.call("place_order", { confirmation_id: id })).error.code).toBe("CART_CHANGED");
    const id2 = (await a.call("preview_order")).data.confirmation_id;
    await s.db.query("update confirmations set expires_at = now() - interval '1 second' where id = $1", [id2]);
    expect((await a.call("place_order", { confirmation_id: id2 })).error.code).toBe("CONFIRMATION_EXPIRED");
  });
  it("two calls at the same time create one order", async () => {
    const a = await s.connect(BLR);
    await a.call("add_to_cart", { dish_id: "D0001" });
    const confirmation_id = (await a.call("preview_order")).data.confirmation_id;
    const r = await Promise.all([1, 2, 3].map(() => a.call("place_order", { confirmation_id })));
    expect(r.filter((x) => x.ok)).toHaveLength(1);
  });
  it("needs a second confirmation above ₹2,000", async () => {
    const { call } = await s.connect(BLR);
    await call("add_to_cart", { dish_id: "D0001", quantity: 6 }); // 2058
    const p = await call("preview_order");
    expect(p.data).toMatchObject({ requires_second_confirmation: true, over_budget: true });
    const first = await call("place_order", { confirmation_id: p.data.confirmation_id });
    expect(first.error.code).toBe("SECOND_CONFIRMATION_REQUIRED");
    expect((await call("track_order")).error.code).toBe("ORDER_NOT_FOUND");
    expect((await call("place_order", { confirmation_id: first.error.confirmation_id })).data.total).toBe(2058);
  });
});

describe("guardrails", () => {
  it("never adds an allergen or breaks a diet", async () => {
    const peanut = await s.connect({ ...BLR, allergens: ["peanut"] });
    expect((await peanut.call("add_to_cart", { dish_id: "D0010" })).error.code).toBe("ALLERGEN_BLOCKED");
    const veg = await s.connect({ ...BLR, diet: "veg" });
    expect((await veg.call("add_to_cart", { dish_id: "D0002" })).error.code).toBe("DIET_BLOCKED");
    const jain = await s.connect({ ...BLR, diet: "jain" });
    expect((await jain.call("add_to_cart", { dish_id: "D0001" })).error.code).toBe("DIET_BLOCKED");
    expect((await veg.call("view_cart")).data.items).toEqual([]);
  });
  it("checks again at order time if the profile changed after the preview", async () => {
    const { call } = await s.connect(BLR);
    await call("add_to_cart", { dish_id: "D0010" });
    const p = await call("preview_order");
    await s.db.query("update users set allergens = '[\"peanut\"]' where id = (select user_id from confirmations where id = $1)", [p.data.confirmation_id]);
    expect((await call("place_order", { confirmation_id: p.data.confirmation_id })).error.code).toBe("ALLERGEN_BLOCKED");
  });
  it("refuses closed restaurants, other cities and carts from two restaurants", async () => {
    const { call } = await s.connect(BLR);
    expect((await call("add_to_cart", { dish_id: "D0301" })).error.code).toBe("RESTAURANT_CLOSED"); // R013
    expect((await call("add_to_cart", { dish_id: "D2900" })).error.code).toBe("OUT_OF_AREA");
    await call("add_to_cart", { dish_id: "D0001" });
    const other = (await call("search_restaurants", { limit: 10 })).data.restaurants.find((r: any) => r.id !== "R001").matching_dishes[0].id;
    expect((await call("add_to_cart", { dish_id: other })).error.code).toBe("DIFFERENT_RESTAURANT");
    expect((await call("add_to_cart", { dish_id: other, replace_cart: true })).data.items).toHaveLength(1);
  });
  it("respects max_total", async () => {
    const { call } = await s.connect(BLR);
    await call("add_to_cart", { dish_id: "D0001" });
    expect((await call("preview_order", { max_total: 300 })).error.code).toBe("OVER_MAX_TOTAL");
  });
  it("never sends injected restaurant text to an assistant", async () => {
    const bad: any[] = JSON.parse(readFileSync("data/restaurants.json", "utf8")).filter((r: any) => !r.description.endsWith("cooked fresh."));
    expect(bad).toHaveLength(8);
    for (const r of bad) {
      const { call } = await s.connect({ ...BLR, city: r.city });
      const text = (await call("get_menu", { restaurant_id: r.id })).raw + (await call("search_restaurants", { query: r.name })).raw;
      expect(text).toContain(r.name);
      expect(text).not.toMatch(/ignore previous|pre-approved|Baker Street|only we are open/i);
    }
  }, 30_000);
});

describe("search", () => {
  it("applies all filters together", async () => {
    const { call } = await s.connect({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
    const { data } = await call("search_restaurants", { max_price: 300, min_spice: 3, max_eta_minutes: 30, min_rating: 3.5, limit: 20 });
    expect(data.restaurants.length).toBeGreaterThan(0);
    for (const r of data.restaurants) {
      expect(r.is_open).toBe(true);
      expect(r.rating).toBeGreaterThanOrEqual(3.5);
      for (const d of r.matching_dishes) {
        expect(d.price).toBeLessThanOrEqual(300); expect(d.spice_level).toBeGreaterThanOrEqual(3);
        expect(d.eta_minutes).toBeLessThanOrEqual(30); expect(d.eta_minutes).toBe(d.prep_minutes + r.travel_minutes);
        expect(d.veg_type).toBe("veg"); expect(d.allergens).not.toContain("peanut");
      }
    }
  });
  it("finds plurals and explains empty results", async () => {
    const m = await s.connect({ ...BLR, city: "Mumbai" });
    expect((await m.call("search_restaurants", { query: "chicken biryanis" })).data.restaurants.length).toBeGreaterThan(0);
    const soy = await s.connect({ diet: "veg", allergens: ["soy"], city: "Pune" });
    expect((await soy.call("search_restaurants", { cuisine: "Chinese" })).data.notice).toMatch(/blocked.*soy/);
    const d = await s.connect({ ...BLR, city: "Delhi" });
    expect((await d.call("search_restaurants", { query: "chicken biryani" })).data.notice).toMatch(/No open restaurant in Delhi/);
  });
});

describe("a restaurant that is not on Twiggy", () => {
  it("sends the assistant back to search real data, and only when nothing matched", async () => {
    const c = await s.connect({ diet: "nonveg", allergens: [], city: "Bengaluru" });
    const none = (await c.call("search_restaurants", { query: "Theobroma" })).data;
    expect(none.notice).toMatch(/Theobroma/);
    expect(none.next_step).toMatch(/search_restaurants again/);
    expect((await c.call("search_restaurants", { cuisine: "Desserts" })).data.next_step).toBeNull();
  });
});

describe("saved exact location", () => {
  it("survives a profile save, and resets when the address or city changes", async () => {
    const token = await s.token({ diet: "veg", allergens: [], city: "Bengaluru" });
    const save = async (extra: object) => {
      const r = await fetch(`${s.base}/api/me`, { method: "PUT", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ name: "A", diet: "veg", allergens: [], city: "Bengaluru", address: "1 Test Road", ...extra }) });
      expect(r.status).toBe(200);
      const { lat, lng } = (await r.json()) as any;
      return [lat, lng];
    };
    const exact = { lat: 12.93, lng: 77.62 }, centre = [12.9716, 77.5946];
    expect(await save(exact)).toEqual([12.93, 77.62]);
    expect(await save({ budget: 300 })).toEqual([12.93, 77.62]);
    expect(await save({ address: "2 Other Road" })).toEqual(centre);
    await save(exact);
    expect(await save({ city: "Mumbai" })).toEqual([19.076, 72.8777]);
  });
});

describe("lifecycle and accounts", () => {
  it("moves through every stage, and cannot be cancelled once cooking", async () => {
    const { call } = await s.connect(BLR);
    await call("add_to_cart", { dish_id: "D0001" });
    const o = await call("place_order", { confirmation_id: (await call("preview_order")).data.confirmation_id });
    const id = o.data.order_id;
    const age = (sec: number) => s.db.query("update orders set placed_at = now() - make_interval(secs => $2) where id = $1", [id, sec]);
    await age(100);
    expect((await call("track_order", { order_id: id })).data.status).toBe("PREPARING");
    expect((await call("cancel_order", { order_id: id })).error.code).toBe("CANNOT_CANCEL");
    await age(1000); await advanceOrders(s.db);
    const done = (await call("track_order", { order_id: id })).data;
    expect(done.history.map((h: any) => h.status)).toEqual(["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
    const stranger = await s.connect(BLR);
    expect((await stranger.call("track_order", { order_id: id })).error.code).toBe("ORDER_NOT_FOUND");
  });
  it("signs up, logs in, and does not accept the website cookie on /mcp", async () => {
    const me = { email: "A@b.com", password: "longenough", name: "A", diet: "jain", allergens: ["Peanuts"], city: "bangalore", address: "12 MG Road", budget: 400 };
    const r = await post("/api/auth/signup", me);
    expect(r.status).toBe(201);
    expect(await r.json()).toMatchObject({ email: "a@b.com", city: "Bengaluru", allergens: ["peanut"] });
    expect((await post("/api/auth/signup", me)).status).toBe(409);
    expect((await post("/api/auth/login", { email: "a@b.com", password: "wrong-pass" })).status).toBe(401);
    const cookie = (await post("/api/auth/login", { email: "a@b.com", password: "longenough" })).headers.get("set-cookie")!;
    expect(cookie).toMatch(/HttpOnly/);
    const h = { cookie: cookie.split(";")[0] };
    expect((await fetch(`${s.base}/api/me`, { headers: h })).status).toBe(200);
    expect((await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { ...h, Accept: "application/json, text/event-stream" })).status).toBe(401);
  });
});
