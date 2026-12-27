export interface Profile { id: string; name: string; email: string; diet: string; allergens: string[]; city: string; address: string; budget: number | null }
export interface CartItem { dish_id: string; name: string; quantity: number; unit_price: number; line_total: number; veg_type: string; spice_level: number }
export interface Cart { restaurant: { id: string; name: string } | null; items: CartItem[]; total: number; eta_minutes: number | null; budget: number | null; over_budget: boolean }
export interface Preview extends Cart { delivery_address: string; warnings: string[]; requires_second_confirmation: boolean }
export interface Order {
  order_id: string; status: string; restaurant: { name: string }; total: number; eta_minutes: number;
  items: { name: string; quantity: number }[]; history: { status: string; at: string }[];
}
export type GenieEvent =
  | { type: "text"; delta: string }
  | { type: "tool_start"; id: string; name: string; args: Record<string, unknown> }
  | { type: "tool_end"; id: string; ok: boolean; summary: string; ms: number }
  | { type: "cart"; cart: Cart } | { type: "preview"; preview: Preview } | { type: "second_confirmation"; total: number }
  | { type: "order"; order: Order } | { type: "done" } | { type: "error"; message: string };

export async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const r = await fetch(`/api${path}`, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error?.message ?? "Could not reach Twiggy. Check your connection.");
  return data;
}

/** Sends a message and calls back for every event Genie streams. */
export async function chat(chatId: string, message: string, onEvent: (e: GenieEvent) => void) {
  const r = await fetch("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: chatId, message }) });
  if (!r.ok || !r.body) throw new Error((await r.json().catch(() => ({}))).error?.message ?? "Genie did not answer. Try again.");
  const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;
    const parts = buffer.split("\n\n");
    buffer = parts.pop()!; // the last part may be incomplete
    for (const p of parts) if (p.startsWith("data: ")) onEvent(JSON.parse(p.slice(6)));
  }
}
