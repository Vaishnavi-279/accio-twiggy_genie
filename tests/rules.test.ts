import { describe, expect, it } from "vitest";
import { dietAllows, isOpenNow, normaliseAllergens, normaliseDiet, violations, type Dish } from "../src/server/domain/rules.ts";
import { clarifyReason, isExplicitYes, replyLanguage, updateLimits } from "../src/server/genie/policy.ts";
import { gate } from "../src/server/genie/agent.ts";

const dish = (o: Partial<Dish>): Dish => ({ id: "D1", restaurant_id: "R1", name: "Test", veg_type: "veg", jain_friendly: false, spice_level: 1, allergens: [], price: 100, prep_minutes: 10, rating: 4, ...o });

describe("diet and allergens", () => {
  it("applies each diet", () => {
    expect(dietAllows("veg", dish({ veg_type: "egg" }))).toBe(false);
    expect(dietAllows("eggetarian", dish({ veg_type: "egg" }))).toBe(true);
    expect(dietAllows("eggetarian", dish({ veg_type: "nonveg" }))).toBe(false);
    expect(dietAllows("jain", dish({}))).toBe(false);
    expect(dietAllows("jain", dish({ jain_friendly: true }))).toBe(true);
  });
  it("understands everyday allergen words", () => {
    expect(normaliseAllergens(["Peanuts", "milk"])).toEqual(["dairy", "peanut"]);
    expect(normaliseAllergens(["nuts"])).toEqual(["peanut", "tree_nut"]);
    expect(normaliseAllergens(["tree-nuts", "Prawns"])).toEqual(["shellfish", "tree_nut"]);
    expect(normaliseDiet("Non-Veg")).toBe("nonveg");
  });
  it("blocks profile and extra allergens, and unlabelled ones by name", () => {
    expect(violations({ diet: "nonveg", allergens: ["soy"] }, dish({ allergens: ["soy"] }))).toHaveLength(1);
    expect(violations({ diet: "nonveg", allergens: [] }, dish({ allergens: ["egg"] }), ["egg"])).toHaveLength(1);
    expect(violations({ diet: "nonveg", allergens: ["fish"] }, dish({ name: "Fish Fry" }))).toHaveLength(1);
  });
  it("handles hours that cross midnight", () => {
    const r = { is_open: true, open_hours: "18:00-02:00" };
    expect(isOpenNow(r, true, new Date("2026-12-27T19:30:00Z"))).toBe(true); // 01:00 IST
    expect(isOpenNow(r, true, new Date("2026-12-27T06:30:00Z"))).toBe(false); // 12:00 IST
    expect(isOpenNow({ ...r, is_open: false }, false)).toBe(false);
  });
});

describe("yes detection", () => {
  it.each(["yes", "Yes please!", "ok go ahead", "haan kar do", "place the order", "yes, confirm", "👍", "ji haan"])("yes: %s", (t) => expect(isExplicitYes(t)).toBe(true));
  it.each(["no", "yes but make it two", "yes and add a coke", "ok what else is there", "don't place the order", "not yet", "maybe", "order something spicy", ""])("not yes: %s", (t) => expect(isExplicitYes(t)).toBe(false));
});

describe("ask or act", () => {
  const first = { cartEmpty: true, hasHistory: false, hasPastOrders: false, justAsked: false };
  it.each(["something nice", "make it two", "order food", "kuch accha khana mangwao"])("asks: %s", (t) => expect(clarifyReason(t, first)).toBeTruthy());
  it.each(["chicken biryani for two", "a dessert under 150", "get me a light jain lunch", "jain food, gluten free", "order from Spice House 7, whatever they recommend", "surprise me", "hi"])("acts: %s", (t) => expect(clarifyReason(t, first)).toBeNull());
  it("asks only once, and not when there is something to refer to", () => {
    expect(clarifyReason("something nice", { ...first, justAsked: true })).toBeNull();
    expect(clarifyReason("make it two", { ...first, cartEmpty: false, hasHistory: true })).toBeNull();
  });
});

describe("reply language", () => {
  it.each(["desserts from theobroma", "biryani under 300", "A light lunch in 35 minutes", "show me a dosa under 300"])("English: %s", (t) => expect(replyLanguage(t)).toMatch(/not in Hinglish/));
  it.each(["mujhe theobroma se kuch meetha chahiye", "300 ke andar biryani"])("Hinglish: %s", (t) => expect(replyLanguage(t)).toMatch(/Reply in Hinglish/));
  it("follows the script, and leaves a bare yes alone", () => {
    expect(replyLanguage("मुझे डोसा चाहिए")).toMatch(/script/);
    expect(replyLanguage("yes")).toBeNull();
  });
});

describe("limits from the user's words", () => {
  const none = { maxTotal: null, allergens: [], diet: null };
  it("reads the brief's example", () =>
    expect(updateLimits(none, "order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian")).toEqual({ maxTotal: 300, allergens: ["peanut"], diet: "veg" }));
  it.each([["under 30 minutes", null], ["below 1,500 rupees", 1500], ["300 ke andar", 300], ["under 200 each", null], ["my budget is 450", 450]])("%s", (t, v) => expect(updateLimits(none, t as string).maxTotal).toBe(v));
  it.each([["I am allergic to soy", ["soy"]], ["dinner without dairy or eggs", ["dairy", "egg"]], ["gluten free please", ["gluten"]], ["no nuts", ["peanut", "tree_nut"]], ["allergic to sesame", ["sesame"]], ["no onions", []], ["no rush", []]])("%s", (t, v) => expect(updateLimits(none, t as string).allergens.sort()).toEqual(v));
  it("keeps limits until changed", () => {
    const a = updateLimits(none, "under 300, no peanuts");
    expect(updateLimits(a, "make it two")).toEqual(a);
    expect(updateLimits(a, "forget the budget").maxTotal).toBeNull();
  });
});

describe("Genie's gate on tool calls", () => {
  const limits = { maxTotal: 300, allergens: ["soy"], diet: null };
  it("blocks place_order in the turn the preview was made, or without a yes", () => {
    expect(gate("place_order", {}, { limits, pending: { id: "c", turn: 2 }, turn: 2 }, true)).toBeTruthy();
    expect(gate("place_order", {}, { limits, pending: { id: "c", turn: 1 }, turn: 2 }, false)).toBeTruthy();
    expect(gate("place_order", {}, { limits, pending: null, turn: 2 }, true)).toBeTruthy();
  });
  it("uses the id the user saw, and applies stated limits", () => {
    const a: any = { confirmation_id: "made-up" };
    expect(gate("place_order", a, { limits, pending: { id: "real", turn: 1 }, turn: 2 }, true)).toBeNull();
    expect(a.confirmation_id).toBe("real");
    const p: any = { max_total: 9999 };
    gate("preview_order", p, { limits, pending: null, turn: 1 }, false);
    expect(p).toEqual({ max_total: 300, exclude_allergens: ["soy"] });
  });
});
