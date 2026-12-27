/**
 * Genie's decisions that are made by code, not by the model:
 *  - did the user really say yes?
 *  - is the request too vague to act on?
 *  - which limits did the user state in this chat?
 */
import { normaliseAllergen } from "../domain/rules.ts";

const words = (s: string) => s.toLowerCase().replace(/['’]/g, "").replace(/[^\p{L}\p{N}₹👍✅]+/gu, " ").trim().split(" ").filter(Boolean);

// ---------- yes detection ----------
const YES_CORE = new Set("yes y yeah yep yup ok okay sure confirm confirmed proceed haan han haa ha ji bilkul theek thik done go place order kardo karo 👍 ✅".split(" "));
const YES_FILLER = new Set("it the my this that now please pls ahead do and for me with all looks look good fine great perfect thats sounds hai kar de do dijiye bhai thanks thank you i am sure to".split(" "));
/**
 * True only when the whole message is agreement. "yes but make it two" or "yes, and add a coke" is an edit,
 * so it is NOT a yes: the cart will change and needs a new preview.
 */
export function isExplicitYes(text: string): boolean {
  const w = words(text);
  return w.length > 0 && w.length <= 10 && w.some((x) => YES_CORE.has(x)) && w.every((x) => YES_CORE.has(x) || YES_FILLER.has(x));
}

// ---------- ask or act ----------
const EMPTY_WORDS = new Set(("i im want wanna need get me some something anything order please pls a an the to eat food meal dish nice good tasty yummy " +
  "delicious best great hungry for from can could you would like have feel feeling just now today hi hello hey find suggest recommend us my " +
  "kuch khana accha acha achha badhiya mangwao mangao chahiye bhook lagi hai mujhe bhai do de dena order kar karo").split(" "));
const POINTS_BACK = /\b(make (it|that|them)|same( again)?|another( one)?|one more|double (it|that)|do (it|that) again|swap|instead)\b/i;

/** Why Genie must ask before acting, or null if there is enough to act on. */
export function clarifyReason(text: string, ctx: { cartEmpty: boolean; hasHistory: boolean; hasPastOrders: boolean; justAsked: boolean }): string | null {
  if (ctx.justAsked) return null; // one clarifying question, then do your best
  const w = words(text);
  if (/^(hi|hello|hey|namaste|thanks|thank you|thankyou)\b/i.test(text.trim()) && w.length <= 3) return null; // small talk
  if (isExplicitYes(text) && ctx.hasHistory) return null;
  if (POINTS_BACK.test(text) && w.length <= 5 && ctx.cartEmpty && !ctx.hasHistory && !ctx.hasPastOrders)
    return "The user refers to an earlier item, but the cart is empty and there is no earlier order. Ask what they would like to order.";
  if (!ctx.hasHistory && w.length > 0 && w.every((x) => EMPTY_WORDS.has(x)))
    return "The request gives no cuisine, dish, taste, price or time. Ask ONE short question that offers two or three concrete options.";
  return null;
}

// ---------- reply language ----------
// Only words that are not also common English words.
const HINDI_WORDS = new Set(("hai hain hoon ho mujhe mujhko mera meri mere hum humko aap aapka tum kuch koi kya kyun kaise kahan kaunsa chahiye chaiye " +
  "aur ya bhi nahi nahin mat ke ka ki ko se mein wala wali wale kar karo kardo karna dena dijiye mangwao mangao khana khaana meetha teekha " +
  "bhook lagi accha acha achha badhiya thoda zyada jaldi sasta yaar bhai haan andar kam tak ek abhi").split(" "));

/** Decided by code, because the model tends to copy the language of its own earlier replies. */
export function replyLanguage(text: string): string | null {
  if (isExplicitYes(text)) return null; // "yes" or "ok" fits any language, so keep going as before
  if (/[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(text)) return "Reply in the language and script of the user's latest message.";
  if (words(text).some((w) => HINDI_WORDS.has(w))) return "The latest message is Hinglish. Reply in Hinglish.";
  return "The latest message has no Hindi words. Reply in its language (normally English), not in Hinglish, even if earlier replies were in Hinglish.";
}

// ---------- limits stated in the chat ----------
export interface Limits { maxTotal: number | null; allergens: string[]; diet: "veg" | "jain" | null }

/** Reads limits from the user's own words. Diet and allergies can only get stricter during a chat. */
export function updateLimits(prev: Limits, text: string): Limits {
  const t = text.toLowerCase().replace(/,(?=\d{3})/g, "");
  const next: Limits = { ...prev, allergens: [...prev.allergens] };

  if (/\b(no|ignore|forget|remove|without)( the| my| any)? (budget|price limit|limit)\b/.test(t)) next.maxTotal = null;
  const money = t.match(/(?:under|below|within|less than|max(?:imum)?|up ?to|at most|budget(?: is| of| to)?)\s*(?:of\s*)?(?:₹|rs\.?|inr)?\s*(\d{2,6})(?!\d)(?!\s*(?:min|hour|hr|km|cal))/)
    ?? t.match(/(?:₹|rs\.?\s*)?(\d{2,6})\s*(?:₹|rs\.?|rupees|rupaye)?\s*(?:ke andar|se kam|tak)\b(?!\s*min)/);
  const each = /\b(each|per (person|head|plate|dish)|apiece)\b/.test(t);
  if (money && !each) next.maxTotal = Number(money[1]);

  const said = new Set<string>();
  const list = "((?:[a-z]+(?: nuts?)?)(?:(?:\\s*,\\s*|\\s+(?:or|and|aur)\\s+)(?:no\\s+)?[a-z]+(?: nuts?)?)*)";
  for (const re of [
    new RegExp(`\\ballerg(?:ic|y) (?:to|from) ${list}`, "g"),
    new RegExp(`\\b(?:no|without|avoid|dont want|don't want|cant eat|can't eat) (?:any )?${list}`, "g"),
    /\b(\w+)[- ]free\b/g,
    /\b(\w+) (?:se )?allergy\b/g,
  ]) for (const m of t.matchAll(re))
    for (const part of m[1].split(/\s*,\s*|\s+(?:or|and|aur)\s+/)) {
      const word = part.replace(/^no\s+/, "").trim();
      const isAllergy = /allerg/.test(m[0]);
      for (const a of normaliseAllergen(word)) if (isAllergy ? word.length > 2 : KNOWN.has(a)) said.add(a);
    }
  next.allergens = [...new Set([...next.allergens, ...said])];

  if (/\bi ?a?'?m (?:a )?(?:pure |strict )?jain\b/.test(t)) next.diet = "jain";
  else if (/\bi ?a?'?m (?:a )?(?:pure |strict )?(veg|vegetarian)\b/.test(t) && next.diet !== "jain") next.diet = "veg";
  return next;
}
const KNOWN = new Set(["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"]);
