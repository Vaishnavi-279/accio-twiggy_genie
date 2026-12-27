import type { Queryable } from "../db.ts";
import { config } from "../config.ts";
import { AppError } from "../errors.ts";
import {
  distanceKm, isOpenNow, normaliseAllergens, safeDescription, travelMinutes, violations,
  type Dish, type Profile, type Restaurant, dietAllows, type Diet,
} from "./rules.ts";

export interface SearchFilters {
  query?: string; cuisine?: string; veg_only?: boolean; diet?: Diet; max_price?: number; min_rating?: number;
  max_eta_minutes?: number; min_spice?: number; max_spice?: number; exclude_allergens?: string[];
  include_closed?: boolean; sort?: "rating" | "price" | "eta"; limit?: number;
}

/** What assistants see. The raw description is deliberately replaced (see rules.safeDescription). */
export function publicRestaurant(p: Profile, r: Restaurant) {
  const km = distanceKm(p, r);
  return {
    id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, description: safeDescription(r), rating: r.rating,
    price_band: r.price_band, open_hours: r.open_hours, is_open: isOpenNow(r, config.enforceOpenHours),
    distance_km: Math.round(km * 10) / 10, travel_minutes: travelMinutes(km),
  };
}
const publicDish = (d: Dish, travel: number) => ({
  id: d.id, name: d.name, price: d.price, veg_type: d.veg_type, jain_friendly: d.jain_friendly, spice_level: d.spice_level,
  allergens: d.allergens, rating: d.rating, prep_minutes: d.prep_minutes, eta_minutes: d.prep_minutes + travel,
});

const STOP = new Set(("a an the some any of for with and or in on to me my i want order get please food foods dish dishes meal " +
  "something nice good tasty from restaurant restaurants near under below").split(" "));
const tokens = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((t) => t && !STOP.has(t)).map((t) => (t.length > 3 ? t.replace(/s$/, "") : t));

/** Every query word must be in the dish name (plus cuisine), or every word in the restaurant name. */
function matchesText(q: string[], d: Dish, r: Restaurant) {
  const dish = tokens(`${d.name} ${r.cuisine}`);
  const rest = tokens(r.name);
  return q.every((t) => dish.some((w) => w.startsWith(t))) || q.every((t) => rest.includes(t));
}

export async function searchRestaurants(q: Queryable, p: Profile, f: SearchFilters) {
  const restaurants = (await q.query<Restaurant>("select * from restaurants where city = $1", [p.city]))
    .filter((r) => f.include_closed || isOpenNow(r, config.enforceOpenHours));
  const byId = new Map(restaurants.map((r) => [r.id, { r, pub: publicRestaurant(p, r) }]));
  const dishes = await q.query<Dish>(
    "select d.* from dishes d join restaurants r on r.id = d.restaurant_id where r.city = $1", [p.city]);

  const words = tokens(f.query ?? "");
  const cuisine = f.cuisine?.trim().toLowerCase();
  const matched = dishes.filter((d) => {
    const x = byId.get(d.restaurant_id);
    return x && (!cuisine || x.r.cuisine.toLowerCase().includes(cuisine)) && (!words.length || matchesText(words, d, x.r));
  });
  const eta = (d: Dish) => d.prep_minutes + byId.get(d.restaurant_id)!.pub.travel_minutes;
  const filtered = matched.filter((d) =>
    (f.max_price == null || d.price <= f.max_price) &&
    (f.min_spice == null || d.spice_level >= f.min_spice) &&
    (f.max_spice == null || d.spice_level <= f.max_spice) &&
    (f.min_rating == null || byId.get(d.restaurant_id)!.r.rating >= f.min_rating) &&
    (f.max_eta_minutes == null || eta(d) <= f.max_eta_minutes));

  // Safety last, so we can say how many otherwise good matches were removed and why.
  const extra = normaliseAllergens(f.exclude_allergens ?? []);
  const reasons = new Map<string, number>();
  const safe = filtered.filter((d) => {
    const why = violations(p, d, extra).map((v) => v.reason);
    if (f.veg_only && d.veg_type !== "veg") why.push("not vegetarian");
    if (f.diet && !dietAllows(f.diet, d)) why.push(`not suitable for a ${f.diet} diet`);
    for (const w of new Set(why)) reasons.set(w, (reasons.get(w) ?? 0) + 1);
    return why.length === 0;
  });

  const sort = f.sort ?? "rating";
  safe.sort((a, b) => sort === "price" ? a.price - b.price : sort === "eta" ? eta(a) - eta(b) : b.rating - a.rating || a.price - b.price);
  const groups = new Map<string, Dish[]>();
  for (const d of safe) groups.set(d.restaurant_id, [...(groups.get(d.restaurant_id) ?? []), d]);
  let ids = [...groups.keys()];
  if (sort === "rating") ids.sort((a, b) => byId.get(b)!.r.rating - byId.get(a)!.r.rating);
  ids = ids.slice(0, f.limit ?? 6);

  return {
    city: p.city,
    matching_dish_count: safe.length,
    restaurants: ids.map((id) => {
      const { pub } = byId.get(id)!;
      const ds = groups.get(id)!;
      return { ...pub, eta_minutes: Math.min(...ds.map(eta)), matching_dishes: ds.slice(0, 4).map((d) => publicDish(d, pub.travel_minutes)) };
    }),
    notice: safe.length ? null : explainEmpty(),
    // Nothing matched the words at all: send the assistant back to real data, so it does not name places from memory.
    next_step: matched.length ? null
      : "Before replying, call search_restaurants again with only the closest cuisine (for a bakery or sweets: Desserts), so you can offer real dishes and prices.",
  };

  function explainEmpty() {
    const what = [f.query, f.cuisine].filter(Boolean).join(" / ") || "that";
    if (!matched.length) return `No open restaurant in ${p.city} has "${what}".`;
    if (!filtered.length) {
      const cheapest = matched.reduce((a, b) => (a.price <= b.price ? a : b));
      const fastest = matched.reduce((a, b) => (eta(a) <= eta(b) ? a : b));
      return `${matched.length} dishes match "${what}" but none fit the filters. Cheapest is ₹${cheapest.price}; fastest is ${eta(fastest)} minutes.`;
    }
    return `${filtered.length} dishes match "${what}" but all are blocked for this user: ` +
      [...reasons].map(([r, n]) => `${r} (${n})`).join(", ") + ". Do not offer them; suggest something else.";
  }
}

export async function getRestaurant(q: Queryable, id: string): Promise<Restaurant> {
  const [r] = await q.query<Restaurant>("select * from restaurants where id = $1", [id.trim().toUpperCase()]);
  if (!r) throw new AppError("RESTAURANT_NOT_FOUND", `No restaurant with id ${id}`, 404);
  return r;
}

/** The full menu, with each dish marked safe or not for this user. */
export async function getMenu(q: Queryable, p: Profile, restaurantId: string) {
  const r = await getRestaurant(q, restaurantId);
  const pub = publicRestaurant(p, r);
  const dishes = await q.query<Dish>("select * from dishes where restaurant_id = $1 order by id", [r.id]);
  return {
    restaurant: pub,
    dishes: dishes.map((d) => {
      const why = violations(p, d).map((v) => v.reason);
      return { ...publicDish(d, pub.travel_minutes), allowed_for_user: why.length === 0, blocked_reasons: why };
    }),
  };
}
