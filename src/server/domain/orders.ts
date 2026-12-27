import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Db, Queryable } from "../db.ts";
import { config } from "../config.ts";
import { AppError } from "../errors.ts";
import { assertOrderable, cartView, loadCart, type LoadedCart } from "./cart.ts";
import { normaliseAllergens, unverifiableAllergens, type Profile } from "./rules.ts";

export const LIFECYCLE = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
export type OrderStatus = (typeof LIFECYCLE)[number] | "CANCELLED";
export const orderBus = new EventEmitter().setMaxListeners(0); // emits (userId, order) whenever a status changes

const newId = (prefix: string) => `${prefix}_${randomBytes(12).toString("base64url")}`;
const fingerprint = (c: LoadedCart) =>
  c.lines.map((l) => `${l.dish.id}x${l.quantity}@${l.dish.price}`).sort().join("|");

async function createConfirmation(q: Queryable, p: Profile, print: string, total: number, extra: string[], stage: number) {
  const id = newId("cnf");
  // Only the newest preview can be confirmed.
  await q.query("update confirmations set expires_at = now() where user_id = $1 and used_at is null and expires_at > now()", [p.id]);
  const [row] = await q.query<{ expires_at: Date }>(
    `insert into confirmations (id, user_id, cart_fingerprint, exclude_allergens, total, stage, expires_at)
     values ($1,$2,$3,$4::jsonb,$5,$6, now() + make_interval(mins => $7)) returning expires_at`,
    [id, p.id, print, JSON.stringify(extra), total, stage, config.confirmationTtlMinutes]);
  return { id, expires_at: row.expires_at.toISOString() };
}

export async function previewOrder(db: Db, p: Profile, opts: { max_total?: number; exclude_allergens?: string[] } = {}) {
  return db.tx(async (q) => {
    const cart = await loadCart(q, p.id);
    if (!cart.restaurant) throw new AppError("CART_EMPTY", "The cart is empty. Add a dish first.");
    const extra = normaliseAllergens(opts.exclude_allergens ?? []);
    for (const l of cart.lines) assertOrderable(p, cart.restaurant, l.dish, extra);
    const view = cartView(p, cart);
    if (opts.max_total != null && view.total > opts.max_total)
      throw new AppError("OVER_MAX_TOTAL", `The cart is ₹${view.total}, above the limit of ₹${opts.max_total} for this request. Change the cart or ask the user to raise the limit.`, 422, { total: view.total });

    const needsSecond = view.total > config.highValueLimit;
    const c = await createConfirmation(q, p, fingerprint(cart), view.total, extra, 1);
    const warnings: string[] = [];
    if (view.over_budget) warnings.push(`The total ₹${view.total} is above the user's usual budget of ₹${p.budget}. Tell them.`);
    if (needsSecond) warnings.push(`The total is above ₹${config.highValueLimit}. The user will have to confirm twice.`);
    for (const a of unverifiableAllergens([...p.allergens, ...extra]))
      warnings.push(`Restaurants do not label "${a}", so it could not be fully checked.`);
    return {
      confirmation_id: c.id, expires_at: c.expires_at, ...view,
      delivery_address: p.address, requires_second_confirmation: needsSecond, warnings,
      next_step: "Show this to the user and wait for an explicit yes before calling place_order.",
    };
  });
}

/**
 * The only way an order is created. The confirmation must exist, belong to this user, be unexpired and unused,
 * and match the cart exactly. All safety rules run again because the profile or restaurant may have changed.
 */
export async function placeOrder(db: Db, p: Profile, confirmationId: string) {
  const result = await db.tx(async (q) => {
    await q.query("select id from users where id = $1 for update", [p.id]); // stops two parallel calls using one id
    const [c] = await q.query<any>("select *, expires_at <= now() as expired from confirmations where id = $1 and user_id = $2", [confirmationId, p.id]);
    if (!c) throw new AppError("CONFIRMATION_INVALID", "Unknown confirmation id. Call preview_order and show the user the result first.", 409);
    if (c.used_at) throw new AppError("CONFIRMATION_USED", "This confirmation id was already used. Call preview_order again for a new order.", 409);
    if (c.expired) throw new AppError("CONFIRMATION_EXPIRED", "This confirmation id has expired. Call preview_order again.", 409);

    const cart = await loadCart(q, p.id);
    if (!cart.restaurant || fingerprint(cart) !== c.cart_fingerprint)
      throw new AppError("CART_CHANGED", "The cart changed after the preview. Call preview_order again.", 409);
    for (const l of cart.lines) assertOrderable(p, cart.restaurant, l.dish, c.exclude_allergens);

    await q.query("update confirmations set used_at = now() where id = $1", [c.id]);
    const view = cartView(p, cart);
    if (view.total > config.highValueLimit && c.stage === 1) {
      const second = await createConfirmation(q, p, c.cart_fingerprint, view.total, c.exclude_allergens, 2);
      return { second, total: view.total };
    }

    const id = newId("ord");
    await q.query(
      "insert into orders (id, user_id, restaurant_id, total, eta_minutes, address, status) values ($1,$2,$3,$4,$5,$6,'PLACED')",
      [id, p.id, cart.restaurant.id, view.total, view.eta_minutes, p.address]);
    for (const l of cart.lines)
      await q.query("insert into order_items values ($1,$2,$3,$4,$5)", [id, l.dish.id, l.dish.name, l.quantity, l.dish.price]);
    await q.query("insert into order_events (order_id, status) values ($1,'PLACED')", [id]);
    await q.query("delete from cart_items where user_id = $1", [p.id]);
    return { order: await getOrder(q, p.id, id) };
  });

  if (result.second)
    // Thrown after the commit, so the second-stage id is saved.
    throw new AppError("SECOND_CONFIRMATION_REQUIRED",
      `NOT placed. The total ₹${result.total} is above ₹${config.highValueLimit}, so ask the user once more. Only after a new yes, call place_order with the new confirmation_id.`,
      409, { confirmation_id: result.second.id, expires_at: result.second.expires_at, total: result.total });
  orderBus.emit("change", p.id, result.order);
  return result.order!;
}

export interface OrderView {
  order_id: string; status: OrderStatus; restaurant: { id: string; name: string };
  items: { dish_id: string; name: string; quantity: number; unit_price: number }[];
  total: number; eta_minutes: number; delivery_address: string; placed_at: string; history: { status: string; at: string }[];
}

export async function getOrder(q: Queryable, userId: string, orderId: string): Promise<OrderView> {
  const [o] = await q.query<any>(
    "select o.*, r.name rname from orders o join restaurants r on r.id = o.restaurant_id where o.id = $1 and o.user_id = $2", [orderId, userId]);
  if (!o) throw new AppError("ORDER_NOT_FOUND", `No order ${orderId} for this user`, 404); // same answer for other people's orders
  const items = await q.query<any>("select dish_id, name, quantity, unit_price from order_items where order_id = $1 order by dish_id", [orderId]);
  const events = await q.query<any>("select status, at from order_events where order_id = $1 order by array_position($2::text[], status)", [orderId, [...LIFECYCLE, "CANCELLED"]]);
  return {
    order_id: o.id, status: o.status, restaurant: { id: o.restaurant_id, name: o.rname }, items, total: o.total,
    eta_minutes: o.eta_minutes, delivery_address: o.address, placed_at: o.placed_at.toISOString(),
    history: events.map((e) => ({ status: e.status, at: e.at.toISOString() })),
  };
}

export async function listOrders(q: Queryable, userId: string, limit = 10) {
  const rows = await q.query<{ id: string }>("select id from orders where user_id = $1 order by placed_at desc limit $2", [userId, limit]);
  return Promise.all(rows.map((r) => getOrder(q, userId, r.id)));
}

export async function trackOrder(db: Db, p: Profile, orderId?: string) {
  let id = orderId;
  if (!id) {
    const [latest] = await db.query<{ id: string }>("select id from orders where user_id = $1 order by placed_at desc limit 1", [p.id]);
    if (!latest) throw new AppError("ORDER_NOT_FOUND", "This user has no orders yet.", 404);
    id = latest.id;
  }
  await advanceOrders(db, id);
  return getOrder(db, p.id, id);
}

export async function cancelOrder(db: Db, p: Profile, orderId: string) {
  await advanceOrders(db, orderId);
  const order = await db.tx(async (q) => {
    const rows = await q.query(
      "update orders set status = 'CANCELLED' where id = $1 and user_id = $2 and status in ('PLACED','ACCEPTED') returning id", [orderId, p.id]);
    const o = await getOrder(q, p.id, orderId);
    if (!rows.length) throw new AppError("CANNOT_CANCEL", `The order is ${o.status}. It can only be cancelled before the kitchen starts preparing it.`, 409);
    await q.query("insert into order_events (order_id, status) values ($1,'CANCELLED')", [orderId]);
    return getOrder(q, p.id, orderId);
  });
  orderBus.emit("change", p.id, order);
  return order;
}

/**
 * The simulator. Status is worked out from the time since the order was placed, so it stays correct even if
 * the server slept or restarted. A timer calls this for all orders; track and cancel call it for one.
 */
export async function advanceOrders(db: Db, onlyId?: string) {
  const active = await db.query<{ id: string; user_id: string; status: string; age: number }>(
    `select id, user_id, status, extract(epoch from now() - placed_at)::float8 age from orders
     where status not in ('DELIVERED','CANCELLED') and ($1::text is null or id = $1)`, [onlyId ?? null]);
  for (const o of active) {
    const target = Math.min(LIFECYCLE.length - 1, Math.floor(o.age / config.stageSeconds));
    const current = LIFECYCLE.indexOf(o.status as any);
    if (target <= current) continue;
    const changed = await db.tx(async (q) => {
      // The status check in WHERE means a cancel that lands first always wins.
      const rows = await q.query("update orders set status = $1 where id = $2 and status = $3 returning id", [LIFECYCLE[target], o.id, o.status]);
      if (!rows.length) return false;
      for (let i = current + 1; i <= target; i++)
        await q.query(
          `insert into order_events (order_id, status, at)
           select id, $2, placed_at + make_interval(secs => $3) from orders where id = $1 on conflict do nothing`,
          [o.id, LIFECYCLE[i], i * config.stageSeconds]);
      return true;
    });
    if (changed) orderBus.emit("change", o.user_id, await getOrder(db, o.user_id, o.id));
  }
}

export function startSimulator(db: Db) {
  let busy = false;
  const t = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await advanceOrders(db); } catch (e) { console.error("simulator:", (e as Error).message); } finally { busy = false; }
  }, 3000);
  return () => clearInterval(t);
}

/** What this user orders most, for "my usual" (G2). */
export async function usualItems(q: Queryable, userId: string) {
  return q.query<{ restaurant: string; restaurant_id: string; dish: string; dish_id: string; times: number }>(
    `select r.name restaurant, r.id restaurant_id, i.name dish, i.dish_id, count(*)::int times
     from orders o join order_items i on i.order_id = o.id join restaurants r on r.id = o.restaurant_id
     where o.user_id = $1 and o.status <> 'CANCELLED' group by 1,2,3,4 order by times desc, max(o.placed_at) desc limit 5`, [userId]);
}
