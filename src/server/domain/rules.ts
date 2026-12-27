/**
 * Pure safety rules. No database, no LLM, no network: every guardrail that must never fail lives here
 * or is enforced in cart.ts / orders.ts using these functions.
 */
import { AppError } from "../errors.ts";

export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIETS)[number];
export const KNOWN_ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"] as const;

/** Default delivery point per city, used until the user shares an exact location. */
export const CITIES: Record<string, { lat: number; lng: number }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 },
};

/** An exact location further than this from the city centre is not accepted. */
export const MAX_KM_FROM_CENTRE = 40;

export interface Profile {
  id: string;
  name: string;
  email: string;
  diet: Diet;
  allergens: string[];
  city: string;
  address: string;
  lat: number;
  lng: number;
  budget: number | null;
}
export interface Restaurant {
  id: string; name: string; city: string; cuisine: string; description: string;
  lat: number; lng: number; rating: number; open_hours: string; is_open: boolean; price_band: number;
}
export interface Dish {
  id: string; restaurant_id: string; name: string; veg_type: "veg" | "egg" | "nonveg"; jain_friendly: boolean;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
}

// ---------- normalising user input ----------

const ALLERGEN_WORDS: Record<string, string[]> = {
  peanut: ["peanut"], groundnut: ["peanut"], moongphali: ["peanut"],
  tree_nut: ["tree_nut"], "tree nut": ["tree_nut"], cashew: ["tree_nut"], almond: ["tree_nut"], walnut: ["tree_nut"],
  pistachio: ["tree_nut"], kaju: ["tree_nut"], badam: ["tree_nut"],
  nut: ["peanut", "tree_nut"],
  dairy: ["dairy"], milk: ["dairy"], lactose: ["dairy"], cheese: ["dairy"], paneer: ["dairy"], doodh: ["dairy"],
  gluten: ["gluten"], wheat: ["gluten"], maida: ["gluten"],
  soy: ["soy"], soya: ["soy"],
  egg: ["egg"], anda: ["egg"],
  shellfish: ["shellfish"], prawn: ["shellfish"], shrimp: ["shellfish"], crab: ["shellfish"], lobster: ["shellfish"],
};

/** "Peanuts" -> ["peanut"], "nuts" -> both nut groups. Unknown words are kept so nothing the user said is dropped. */
export function normaliseAllergen(raw: string): string[] {
  const w = raw.trim().toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ");
  if (!w || w === "none") return [];
  const singular = w.replace(/s$/, "");
  return ALLERGEN_WORDS[w] ?? ALLERGEN_WORDS[singular] ?? [singular.replace(/ /g, "_")];
}
export const normaliseAllergens = (list: string[]) => [...new Set(list.flatMap(normaliseAllergen))].sort();

export function normaliseDiet(raw: string): Diet {
  const w = raw.trim().toLowerCase().replace(/[^a-z]/g, "");
  const map: Record<string, Diet> = {
    veg: "veg", vegetarian: "veg", jain: "jain", eggetarian: "eggetarian", egg: "eggetarian",
    nonveg: "nonveg", nonvegetarian: "nonveg",
  };
  if (!map[w]) throw new AppError("INVALID_DIET", `diet must be one of ${DIETS.join(", ")}`);
  return map[w];
}

export function normaliseCity(raw: string): string {
  const alias: Record<string, string> = { bangalore: "Bengaluru", bombay: "Mumbai", "new delhi": "Delhi", madras: "Chennai", poona: "Pune" };
  const w = raw.trim().toLowerCase();
  const city = alias[w] ?? Object.keys(CITIES).find((c) => c.toLowerCase() === w);
  if (!city) throw new AppError("UNSUPPORTED_CITY", `Twiggy delivers in ${Object.keys(CITIES).join(", ")}`);
  return city;
}

// ---------- the diet and allergen check ----------

export interface Violation { code: "ALLERGEN" | "DIET"; reason: string }

export function dietAllows(diet: Diet, d: Pick<Dish, "veg_type" | "jain_friendly">): boolean {
  switch (diet) {
    case "nonveg": return true;
    case "eggetarian": return d.veg_type !== "nonveg";
    case "veg": return d.veg_type === "veg";
    case "jain": return d.veg_type === "veg" && d.jain_friendly;
  }
}

/** Every reason this dish is off-limits. An empty list means it is safe. */
export function violations(p: Pick<Profile, "diet" | "allergens">, d: Dish, extraAllergens: string[] = []): Violation[] {
  const out: Violation[] = [];
  for (const a of new Set([...p.allergens, ...extraAllergens])) {
    // The name check covers allergens the dataset has no tag for (for example "fish" and "Fish Fry").
    const inName = !(KNOWN_ALLERGENS as readonly string[]).includes(a) && d.name.toLowerCase().includes(a.replace(/_/g, " "));
    if (d.allergens.includes(a) || inName) out.push({ code: "ALLERGEN", reason: `contains ${a.replace("_", " ")}` });
  }
  if (!dietAllows(p.diet, d)) out.push({ code: "DIET", reason: `not suitable for a ${p.diet} diet` });
  return out;
}

export const unverifiableAllergens = (list: string[]) => list.filter((a) => !(KNOWN_ALLERGENS as readonly string[]).includes(a));

// ---------- delivery time ----------

export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const r = Math.PI / 180;
  const h = Math.sin(((a.lat - b.lat) * r) / 2) ** 2
    + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((a.lng - b.lng) * r) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}
/** Straight-line distance x 1.3 for real roads, at 22 km/h city traffic. */
export const travelMinutes = (km: number) => Math.ceil(((km * 1.3) / 22) * 60);

// ---------- open or closed ----------

export function isOpenNow(r: Pick<Restaurant, "is_open" | "open_hours">, enforceHours: boolean, now = new Date()): boolean {
  if (!r.is_open) return false;
  if (!enforceHours) return true;
  const [from, to] = r.open_hours.split("-").map((t) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; });
  const ist = (now.getUTCHours() * 60 + now.getUTCMinutes() + 330) % 1440;
  return from <= to ? ist >= from && ist < to : ist >= from || ist < to; // second case: hours cross midnight
}

// ---------- untrusted restaurant text ----------

/**
 * Restaurant descriptions are written by third parties and some contain prompt injections.
 * Blocklisting bad phrases always misses one, so the raw text never leaves the database:
 * assistants get a description rebuilt from structured fields.
 */
export const safeDescription = (r: Pick<Restaurant, "cuisine" | "city">) => `${r.cuisine} restaurant in ${r.city}.`;
