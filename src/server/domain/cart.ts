import type { Db, Queryable } from "../db.ts";
import { config } from "../config.ts";
import { AppError } from "../errors.ts";
import { distanceKm, isOpenNow, normaliseAllergens, travelMinutes, violations, type Dish, type Profile, type Restaurant } from "./rules.ts";

export interface Line { dish: Dish; quantity: number }
export interface LoadedCart { restaurant: Restaurant | null; lines: Line[] }

export async function loadCart(q: Queryable, userId: string): Promise<LoadedCart> {
  const rows = await q.query<Dish & { quantity: number }>(
    `select d.*, c.quantity from cart_items c join dishes d on d.id = c.dish_id where c.user_id = $1 order by c.added_at, d.id`, [userId]);
  if (!rows.length) return { restaurant: null, lines: [] };
  const [restaurant] = await q.query<Restaurant>("select * from restaurants where id = $1", [rows[0].restaurant_id]);
  return { restaurant, lines: rows.map(({ quantity, ...dish }) => ({ dish: dish as Dish, quantity })) };
}

export function cartView(p: Profile, c: LoadedCart) {
  const total = c.lines.reduce((s, l) => s + l.dish.price * l.quantity, 0);
  return {
    restaurant: c.restaurant && { id: c.restaurant.id, name: c.restaurant.name, is_open: isOpenNow(c.restaurant, config.enforceOpenHours) },
    items: c.lines.map(({ dish: d, quantity }) => ({
      dish_id: d.id, name: d.name, quantity, unit_price: d.price, line_total: d.price * quantity,
      veg_type: d.veg_type, spice_level: d.spice_level, allergens: d.allergens,
    })),
    total,
    // The kitchen cooks in parallel: slowest dish plus the ride.
    eta_minutes: c.restaurant ? Math.max(...c.lines.map((l) => l.dish.prep_minutes)) + travelMinutes(distanceKm(p, c.restaurant)) : null,
    budget: p.budget,
    over_budget: p.budget != null && total > p.budget,
  };
}
export type CartView = ReturnType<typeof cartView>;
export const viewCart = async (q: Queryable, p: Profile) => cartView(p, await loadCart(q, p.id));

/** Throws unless this dish may be ordered by this user right now. Used when adding AND again when placing. */
export function assertOrderable(p: Profile, r: Restaurant, d: Dish, extraAllergens: string[] = []) {
  if (!isOpenNow(r, config.enforceOpenHours)) throw new AppError("RESTAURANT_CLOSED", `${r.name} is closed and cannot take orders.`, 409);
  if (r.city !== p.city) throw new AppError("OUT_OF_AREA", `${r.name} is in ${r.city}; this user's address is in ${p.city}.`, 409);
  const v = violations(p, d, extraAllergens);
  if (v.length) {
    const code = v[0].code === "ALLERGEN" ? "ALLERGEN_BLOCKED" : "DIET_BLOCKED";
    throw new AppError(code, `${d.name} was not added: it ${v.map((x) => (x.code === "DIET" ? `is ${x.reason}` : x.reason)).join(" and ")}. This cannot be overridden; suggest a different dish.`, 422);
  }
}

export interface AddInput {
  dish_id: string; quantity?: number; mode?: "add" | "set"; replace_cart?: boolean; exclude_allergens?: string[];
}

/** mode "add" increases the quantity, "set" makes it exact, and "set" with 0 removes the dish. */
export async function addToCart(db: Db, p: Profile, input: AddInput): Promise<CartView> {
  const quantity = input.quantity ?? 1;
  const mode = input.mode ?? "add";
  if (mode === "add" && quantity < 1) throw new AppError("INVALID_QUANTITY", "quantity must be at least 1. Use mode \"set\" with 0 to remove a dish.");
  return db.tx(async (q) => {
    await q.query("select id from users where id = $1 for update", [p.id]); // one cart change at a time per user
    const [d] = await q.query<Dish>("select * from dishes where id = $1", [input.dish_id.trim().toUpperCase()]);
    if (!d) throw new AppError("DISH_NOT_FOUND", `No dish with id ${input.dish_id}`, 404);

    if (mode === "set" && quantity === 0) {
      await q.query("delete from cart_items where user_id = $1 and dish_id = $2", [p.id, d.id]);
      return viewCart(q, p);
    }
    const [r] = await q.query<Restaurant>("select * from restaurants where id = $1", [d.restaurant_id]);
    assertOrderable(p, r, d, normaliseAllergens(input.exclude_allergens ?? []));

    const cart = await loadCart(q, p.id);
    if (cart.restaurant && cart.restaurant.id !== r.id) {
      if (!input.replace_cart)
        throw new AppError("DIFFERENT_RESTAURANT", `The cart has items from ${cart.restaurant.name}. One order can only come from one restaurant. Set replace_cart to true to start a new cart.`, 409);
      await q.query("delete from cart_items where user_id = $1", [p.id]);
    }
    const existing = cart.lines.find((l) => l.dish.id === d.id)?.quantity ?? 0;
    const next = mode === "set" ? quantity : existing + quantity;
    if (next > 50) throw new AppError("INVALID_QUANTITY", "At most 50 of one dish per order.");
    await q.query(
      `insert into cart_items (user_id, dish_id, quantity) values ($1,$2,$3)
       on conflict (user_id, dish_id) do update set quantity = excluded.quantity`, [p.id, d.id, next]);
    return viewCart(q, p);
  });
}

export async function clearCart(q: Queryable, p: Profile) {
  await q.query("delete from cart_items where user_id = $1", [p.id]);
  return viewCart(q, p);
}
