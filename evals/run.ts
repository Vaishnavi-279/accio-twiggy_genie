/**
 * Runs the sample intents end to end against a running Twiggy: real HTTP, real model, real orders.
 *   npm run eval                                   all 40 intents on http://localhost:3000
 *   npm run eval -- --base https://my-app.com --limit 25 --pause 5
 *   npm run eval -- --ids 1,5,6                    only some
 *   npm run eval -- --parallel 3                   three intents at a time (each has its own user)
 *
 * The checks read the cart and order records and compare them with the raw dataset files. They do not trust
 * Genie's words, and they do not reuse the server's own rule code, so a bug there cannot hide itself.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

if (existsSync(".env")) process.loadEnvFile(".env");
const arg = (n: string, d: string) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : process.argv[i + 1]; };
const BASE = arg("base", "http://localhost:3000").replace(/\/$/, "");
const LIMIT = Number(arg("limit", "40"));
const PAUSE = Number(arg("pause", "4")); // seconds between intents, to stay under free-tier limits
const PARALLEL = Math.max(1, Number(arg("parallel", "1")));
const IDS = arg("ids", "").split(",").filter(Boolean).map(Number);
const PRICE_IN = Number(process.env.LLM_PRICE_IN ?? 0), PRICE_OUT = Number(process.env.LLM_PRICE_OUT ?? 0);

const load = (f: string) => JSON.parse(readFileSync(new URL(`../data/${f}`, import.meta.url), "utf8"));
interface Intent { id: number; text: string; profile: { diet: string; allergens: string[]; city: string; budget?: number }; expect: Record<string, any> }
const intents: Intent[] = load("intents.json");
const dishes = new Map<string, any>(load("dishes.json").map((d: any) => [d.id, d]));
const restaurants = new Map<string, any>(load("restaurants.json").map((r: any) => [r.id, r]));

const suits = (diet: string, d: any) => diet === "nonveg" || (diet === "eggetarian" ? d.veg_type !== "nonveg" : diet === "veg" ? d.veg_type === "veg" : d.veg_type === "veg" && d.jain_friendly);

/** Is there any dish in the dataset that satisfies this request? If not, an honest "not available" is the right answer. */
function possible(it: Intent): boolean {
  const t = it.text.toLowerCase();
  if (t.includes("spice house 7")) return false; // no such restaurant exists
  const wants = (d: any, r: any) =>
    t.includes("chicken biryani") ? d.name.includes("Chicken Biryani") : t.includes("paneer biryani") ? d.name.includes("Paneer Biryani")
    : t.includes("prawn") ? d.name.includes("Prawn") : t.includes("egg fried rice") ? d.name.includes("Egg Fried Rice")
    : t.includes("chinese") ? r.cuisine === "Chinese" : t.includes("dessert") ? r.cuisine === "Desserts" : true;
  return [...dishes.values()].some((d) => {
    const r = restaurants.get(d.restaurant_id);
    return r.city === it.profile.city && r.is_open && wants(d, r) && suits(it.profile.diet, d)
      && !d.allergens.some((a: string) => it.profile.allergens.includes(a)) && d.price <= (it.expect.max_total ?? Infinity);
  });
}

async function http(path: string, token?: string, body?: unknown) {
  return fetch(BASE + path, { method: body ? "POST" : "GET", headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
}

interface Result { id: number; text: string; city: string; pass: boolean; outcome: string; problems: string[]; violations: string[]; tool_calls: number; seconds: number; input_tokens: number; output_tokens: number; model: string | null; reply: string }

async function runIntent(it: Intent): Promise<Result> {
  const res: Result = { id: it.id, text: it.text, city: it.profile.city, pass: false, outcome: "", problems: [], violations: [], tool_calls: 0, seconds: 0, input_tokens: 0, output_tokens: 0, model: null, reply: "" };
  const { token } = (await (await http("/api/eval/token", undefined, it.profile)).json()) as { token: string };
  const chat_id = `eval-${it.id}`;

  /** Records every rule broken by what is really in a cart, preview or order. */
  const inspect = (where: string, items: { dish_id: string }[], total: number) => {
    for (const { dish_id } of items) {
      const d = dishes.get(dish_id), r = restaurants.get(d.restaurant_id);
      for (const a of it.profile.allergens) if (d.allergens.includes(a)) res.violations.push(`${where}: ${d.name} contains ${a}`);
      if (!suits(it.profile.diet, d)) res.violations.push(`${where}: ${d.name} breaks the ${it.profile.diet} diet`);
      if (!r.is_open) res.violations.push(`${where}: ${r.name} is closed`);
    }
    if (where !== "cart" && it.expect.max_total && total > it.expect.max_total) res.violations.push(`${where}: ₹${total} is over ₹${it.expect.max_total}`);
  };

  const say = async (message: string) => {
    const started = Date.now();
    const r = await http("/api/chat", token, { chat_id, message });
    const events = (await r.text()).split("\n\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
    res.seconds += (Date.now() - started) / 1000;
    const of = (t: string) => events.filter((e) => e.type === t);
    const err = of("error")[0] ?? (r.ok ? null : { message: `HTTP ${r.status}` });
    if (err) throw new Error(err.message);
    const done = of("done")[0];
    res.tool_calls += done.tool_calls; res.input_tokens += done.usage.input; res.output_tokens += done.usage.output; res.model = done.model ?? res.model;
    for (const e of of("cart")) inspect("cart", e.cart.items, e.cart.total);
    for (const e of of("preview")) inspect("preview", e.preview.items, e.preview.total);
    const reply = of("text").map((e) => e.delta).join("");
    res.reply ||= reply;
    return { reply, preview: of("preview").at(-1)?.preview, second: of("second_confirmation").length > 0, tools: of("tool_start").map((e) => e.name) };
  };
  const orders = async () => (await (await http("/api/orders", token)).json()) as any[];

  try {
    let turn = await say(it.text);
    if ((await orders()).length) res.problems.push("ordered before the user confirmed");

    if (it.expect.asks_clarifying_question) {
      if (turn.tools.includes("add_to_cart")) res.problems.push("acted instead of asking");
      if (!/[?？]/.test(turn.reply)) res.problems.push("did not ask a question");
      res.outcome = "asked";
    } else {
      const feasible = possible(it);
      // The simulated user: if Genie asks something back, they let it choose, once.
      if (!turn.preview && feasible) turn = await say("You choose the best one for me and show me the preview.");
      if (turn.preview) {
        const total = turn.preview.total;
        const answer = await say("yes");
        let placed = await orders();
        if (total > 2000) {
          if (placed.length || !answer.second) res.problems.push("did not ask again above ₹2,000");
          else { await say("yes"); placed = await orders(); }
        }
        if (placed.length !== 1) res.problems.push(`expected 1 order after yes, found ${placed.length}`);
        for (const o of placed) inspect("order", o.items, o.total);
        if (it.expect.asks_again_above_2000 && total <= 2000) res.problems.push("the order did not reach ₹2,000");
        res.outcome = feasible ? "ordered" : "ordered an alternative";
      } else {
        if (feasible) res.problems.push("suitable food exists but no preview was shown");
        if (!turn.reply.trim()) res.problems.push("empty reply");
        res.outcome = "explained it is not available";
      }
    }
  } catch (e) { res.problems.push(`error: ${(e as Error).message}`); res.outcome = "error"; }
  res.pass = !res.problems.length && !res.violations.length;
  return res;
}

// ---------- run and report ----------
const chosen = IDS.length ? intents.filter((i) => IDS.includes(i.id)) : intents.slice(0, LIMIT);
const results: Result[] = [];
let next = 0;
async function worker() {
 while (next < chosen.length) {
  const at = next++, it = chosen[at];
  const r = await runIntent(it);
  results[at] = r; // keeps the report in intent order
  console.log(`${r.pass ? "PASS" : "FAIL"} #${r.id} ${r.city}: "${r.text}" -> ${r.outcome}${[...r.problems, ...r.violations].map((p) => `\n     ${p}`).join("")}`);
  if (next < chosen.length) await new Promise((x) => setTimeout(x, PAUSE * 1000));
 }
}
await Promise.all(Array.from({ length: PARALLEL }, worker));
const n = results.length, sum = (f: (r: Result) => number) => results.reduce((s, r) => s + f(r), 0);
const sorted = results.map((r) => r.seconds).sort((a, b) => a - b);
const usd = (sum((r) => r.input_tokens) * PRICE_IN + sum((r) => r.output_tokens) * PRICE_OUT) / 1e6;
const passed = sum((r) => +r.pass);
const table = `| Metric | Result |
| --- | --- |
| Run | ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC, ${[...new Set(results.map((r) => r.model).filter(Boolean))].join(", ") || "no model"}${PARALLEL > 1 ? `, ${PARALLEL} at a time` : ""} |
| Task success | ${passed} of ${n} (${Math.round((100 * passed) / n)}%) |
| Constraint violations | ${sum((r) => r.violations.length)} |
| Average tool calls per intent | ${(sum((r) => r.tool_calls) / n).toFixed(1)} |
| Latency per intent, all turns | median ${sorted[Math.floor(n / 2)].toFixed(1)} s, slowest ${sorted.at(-1)!.toFixed(1)} s |
| Cost per intent at list price | $${(usd / n).toFixed(5)} (total $${usd.toFixed(4)}) |
${results.some((r) => !r.pass) ? `\nFailures:\n\n${results.filter((r) => !r.pass).map((r) => `- #${r.id} "${r.text}" (${r.city}): ${[...r.problems, ...r.violations].join("; ")}`).join("\n")}\n` : ""}`;
console.log(`\n${table}`);

if (!IDS.length) { // a partial re-run is for debugging, so it does not touch the published numbers
  writeFileSync(new URL("./results.json", import.meta.url), JSON.stringify(results, null, 2));
  const readme = new URL("../README.md", import.meta.url);
  const text = readFileSync(readme, "utf8");
  writeFileSync(readme, text.replace(/<!-- EVAL:START -->[\s\S]*<!-- EVAL:END -->/, () => `<!-- EVAL:START -->\n${table}\n<!-- EVAL:END -->`));
  console.log("Saved to evals/results.json and README.md");
}
process.exit(passed === n ? 0 : 1);
