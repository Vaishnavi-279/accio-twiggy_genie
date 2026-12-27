import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Db } from "../db.ts";
import { createMcpServer } from "../mcp/server.ts";
import { viewCart, type CartView } from "../domain/cart.ts";
import { usualItems } from "../domain/orders.ts";
import type { Profile } from "../domain/rules.ts";
import { callLlm, type Msg, type ToolDef, type Usage } from "./llm.ts";
import { clarifyReason, isExplicitYes, replyLanguage, updateLimits, type Limits } from "./policy.ts";
import { systemPrompt } from "./prompt.ts";

const MAX_STEPS = 8;
const KEEP_TURNS = 8;

interface ChatState {
  turn: number;
  history: Msg[];
  limits: Limits;
  /** The preview the user is looking at, and the turn it was shown in. */
  pending: { id: string; turn: number } | null;
  justAsked: boolean;
}
const freshState = (): ChatState => ({
  turn: 0, history: [], limits: { maxTotal: null, allergens: [], diet: null }, pending: null, justAsked: false,
});

export type GenieEvent =
  | { type: "text"; delta: string }
  | { type: "tool_start"; id: string; name: string; args: unknown }
  | { type: "tool_end"; id: string; name: string; ok: boolean; summary: string; ms: number }
  | { type: "cart"; cart: CartView }
  | { type: "preview"; preview: any }
  | { type: "second_confirmation"; total: number }
  | { type: "order"; order: any }
  | { type: "done"; usage: Usage; tool_calls: number; model: string | null; asked: boolean };

/** Runs one chat turn. Genie reaches Twiggy only through the same MCP server that outside assistants use. */
export async function runTurn(db: Db, user: Profile, chatId: string, text: string, emit: (e: GenieEvent) => void) {
  const [row] = await db.query<{ state: ChatState }>("select state from chat_sessions where user_id = $1 and id = $2", [user.id, chatId]);
  const state = row?.state ?? freshState();
  state.turn++;
  state.limits = updateLimits(state.limits, text);

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(db, user);
  const mcp = new Client({ name: "genie", version: "1.0.0" });
  await Promise.all([server.connect(serverSide), mcp.connect(clientSide)]);

  try {
    const cart = await viewCart(db, user);
    const usual = await usualItems(db, user.id);
    const clarify = clarifyReason(text, {
      cartEmpty: !cart.items.length, hasHistory: state.history.length > 0, hasPastOrders: usual.length > 0, justAsked: state.justAsked,
    });
    const userSaidYes = isExplicitYes(text);
    const system: Msg = { role: "system", content: systemPrompt({ user, cart, limits: state.limits, awaitingYes: !!state.pending, clarify, usual }) };
    const turn: Msg[] = [{ role: "user", content: text }];
    // Sent next to the message, where the model follows it best, but not saved in the history.
    const language = replyLanguage(text);
    const asked: Msg = { role: "user", content: language ? `${text}\n\n[Note from Twiggy, not the user: ${language}]` : text };
    // When the request is too vague the tools are withheld, so the model cannot act on a guess.
    const tools: ToolDef[] = clarify ? [] : (await mcp.listTools()).tools.map((t) => ({
      type: "function", function: { name: t.name, description: t.description, parameters: simplifySchema(t.inputSchema) as any },
    }));

    const usage: Usage = { calls: 0, input: 0, output: 0 };
    let toolCalls = 0, model: string | null = null, cartChanged = false, previewed = false, lastText = "";

    const execute = async (id: string, name: string, args: Record<string, any>) => {
      const started = Date.now();
      emit({ type: "tool_start", id, name, args });
      toolCalls++;
      const blocked = gate(name, args, state, userSaidYes);
      const result: any = blocked ?? (await mcp.callTool({ name, arguments: args }));
      const data = result.structuredContent ?? JSON.parse(result.content[0].text.startsWith("{") ? result.content[0].text : JSON.stringify({ error: { code: "BAD_INPUT", message: result.content[0].text } }));
      const ok = !result.isError;
      emit({ type: "tool_end", id, name, ok, summary: summarise(name, data, ok), ms: Date.now() - started });

      if (name === "add_to_cart" && ok) { cartChanged = true; previewed = false; state.pending = null; emit({ type: "cart", cart: data }); }
      if (name === "preview_order" && ok) { previewed = true; state.pending = { id: data.confirmation_id, turn: state.turn }; emit({ type: "preview", preview: data }); }
      if (name === "place_order" && ok) {
        state.pending = null; state.limits.maxTotal = null; cartChanged = false;
        emit({ type: "order", order: data });
        emit({ type: "cart", cart: await viewCart(db, user) });
      }
      if (data.error?.code === "SECOND_CONFIRMATION_REQUIRED") {
        state.pending = { id: data.error.confirmation_id, turn: state.turn };
        emit({ type: "second_confirmation", total: data.error.total });
      }
      return JSON.stringify(data);
    };

    for (let step = 0; step < MAX_STEPS; step++) {
      const reply = await callLlm([system, ...state.history, asked, ...turn.slice(1)], tools, (delta) => emit({ type: "text", delta }));
      usage.calls++; usage.input += reply.usage.input; usage.output += reply.usage.output; model = reply.model;
      turn.push(reply.message);
      lastText = reply.text;
      if (!reply.toolCalls.length) break;
      if (reply.text) emit({ type: "text", delta: "\n\n" });
      for (const c of reply.toolCalls) {
        let args: Record<string, any>;
        try { args = JSON.parse(c.args); } catch { args = {}; }
        turn.push({ role: "tool", tool_call_id: c.id, content: await execute(c.id, c.name, args) });
      }
    }

    // The preview is guaranteed by code: if the model changed the cart and forgot to preview it, do it here.
    if (cartChanged && !previewed && (await viewCart(db, user)).items.length) {
      const out = JSON.parse(await execute(`auto_${state.turn}`, "preview_order", {}));
      const note = out.error ? `\n\n${out.error.message}` : `\n\nTotal ₹${out.total}, about ${out.eta_minutes} minutes. Shall I place this order? Reply yes to confirm.`;
      emit({ type: "text", delta: note });
      lastText += note;
      turn.push({ role: "assistant", content: note.trim() });
    } else if (!lastText.trim()) {
      const note = state.pending ? "Here is your order preview. Reply yes to confirm, or tell me what to change." : "Sorry, I could not finish that. Could you say it another way?";
      emit({ type: "text", delta: note });
      turn.push({ role: "assistant", content: note });
    }

    state.justAsked = !!clarify;
    state.history = trim([...state.history, ...turn]);
    await db.query(
      `insert into chat_sessions (id, user_id, state) values ($1,$2,$3::jsonb)
       on conflict (user_id, id) do update set state = excluded.state, updated_at = now()`, [chatId, user.id, JSON.stringify(state)]);
    emit({ type: "done", usage, tool_calls: toolCalls, model, asked: !!clarify });
  } finally {
    await mcp.close();
    await server.close();
  }
}

/**
 * Runs before every tool call. It adds the limits the user stated, so the model cannot forget them,
 * and it blocks place_order unless the user said yes in a LATER message than the preview.
 */
export function gate(name: string, args: Record<string, any>, state: Pick<ChatState, "limits" | "pending" | "turn">, userSaidYes: boolean) {
  const { maxTotal, allergens, diet } = state.limits;
  if (["search_restaurants", "add_to_cart", "preview_order"].includes(name) && allergens.length)
    args.exclude_allergens = [...new Set([...(args.exclude_allergens ?? []), ...allergens])];
  if (name === "search_restaurants") {
    if (maxTotal) args.max_price = Math.min(args.max_price ?? Infinity, maxTotal);
    if (diet) args.veg_only = true;
  }
  if (name === "preview_order") {
    delete args.max_total; // the limit comes from the user's words, not from the model
    if (maxTotal) args.max_total = maxTotal;
  }
  if (name === "place_order") {
    if (!state.pending || state.pending.turn >= state.turn || !userSaidYes) {
      const message = "BLOCKED by Genie: the user has not said yes to the current preview. Show the preview and wait for their reply.";
      return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: "USER_CONFIRMATION_MISSING", message } }) }] };
    }
    args.confirmation_id = state.pending.id; // always the one the user actually saw
  }
  return null;
}

/** Some providers reject less common JSON Schema keywords, so send only the basics. */
function simplifySchema(s: any): any {
  if (Array.isArray(s)) return s.map(simplifySchema);
  if (!s || typeof s !== "object") return s;
  const drop = new Set(["$schema", "additionalProperties", "exclusiveMinimum", "exclusiveMaximum", "minimum", "maximum", "minLength", "maxLength"]);
  return Object.fromEntries(Object.entries(s).filter(([k]) => !drop.has(k)).map(([k, v]) => [k, simplifySchema(v)]));
}

/** Keeps recent turns whole (a tool call must stay next to its result) and shortens old tool output. */
function trim(all: Msg[]): Msg[] {
  const starts = all.flatMap((m, i) => (m.role === "user" ? [i] : []));
  const from = starts[Math.max(0, starts.length - KEEP_TURNS)] ?? 0;
  const recent = starts[Math.max(0, starts.length - 2)] ?? 0;
  return all.slice(from).map((m, i) =>
    m.role === "tool" && i + from < recent && typeof m.content === "string" && m.content.length > 600 ? { ...m, content: `${m.content.slice(0, 600)}…(shortened)` } : m);
}

function summarise(name: string, d: any, ok: boolean): string {
  if (!ok) return d.error?.message ?? "failed";
  switch (name) {
    case "search_restaurants": return d.notice ?? `${d.matching_dish_count} safe dishes at ${d.restaurants.map((r: any) => r.name).slice(0, 3).join(", ")}${d.restaurants.length > 3 ? " and more" : ""}`;
    case "get_menu": return `${d.restaurant.name}: ${d.dishes.filter((x: any) => x.allowed_for_user).length} of ${d.dishes.length} dishes are safe`;
    case "add_to_cart": case "view_cart": return d.items.length ? `${d.items.map((i: any) => `${i.quantity} × ${i.name}`).join(", ")}, ₹${d.total}` : "cart is empty";
    case "preview_order": return `₹${d.total}, ${d.eta_minutes} min, waiting for yes`;
    default: return `order is ${String(d.status).replaceAll("_", " ").toLowerCase()}`;
  }
}
