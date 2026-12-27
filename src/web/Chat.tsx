import { useEffect, useRef, useState } from "react";
import { api, chat, type Cart, type Order, type Preview, type Profile } from "./api.ts";
import { ConnectModal, Logo, ProfileModal } from "./Account.tsx";
import { canListen, speak, useMic } from "./voice.ts";

interface Tool { id: string; name: string; args: Record<string, unknown>; summary?: string; ok?: boolean; ms?: number }
type Item =
  | { kind: "user"; text: string }
  | { kind: "genie"; text: string; tools: Tool[]; preview?: Preview; second?: number; error?: string; live: boolean }
  | { kind: "order"; order: Order };

const STAGES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
const LABEL: Record<string, string> = { PLACED: "Order placed", ACCEPTED: "Accepted", PREPARING: "Cooking", OUT_FOR_DELIVERY: "On the way", DELIVERED: "Delivered", CANCELLED: "Cancelled" };
const TOOL: Record<string, string> = {
  search_restaurants: "Searched", get_menu: "Read the menu", add_to_cart: "Changed the cart", view_cart: "Checked the cart",
  preview_order: "Prepared a preview", place_order: "Placed the order", track_order: "Checked the order", cancel_order: "Cancelled the order",
};

function ideas() {
  const h = new Date().getHours();
  if (h < 11) return ["Idli or dosa for breakfast", "Something light, under ₹200", "Kuch halka nashta mangwao"];
  if (h < 16) return ["A light lunch in 35 minutes", "Biryani for two", "Kuch spicy, 300 ke andar"];
  if (h < 19) return ["Evening chaat under ₹200", "Something sweet", "Pav bhaji mangwa do"];
  return ["Something spicy under ₹300", "Dinner for two", "Kuch accha North Indian, 400 ke andar"];
}

const VegMark = ({ type }: { type: string }) => <span className={`mark ${type}`} role="img" aria-label={type === "nonveg" ? "non-vegetarian" : type === "egg" ? "contains egg" : "vegetarian"} />;

function Tracker({ order }: { order: Order }) {
  if (order.status === "CANCELLED") return <p className="muted">This order was cancelled.</p>;
  const now = STAGES.indexOf(order.status);
  return <ol className="twig">{STAGES.map((s, i) => <li key={s} className={i <= now ? "done" : ""} aria-current={i === now ? "step" : undefined}>{LABEL[s]}</li>)}</ol>;
}

export function ChatPage({ user, setUser }: { user: Profile; setUser: (u: Profile | null) => void }) {
  const [items, setItems] = useState<Item[]>([]);
  const [cart, setCart] = useState<Cart | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [voice, setVoice] = useState(false);
  const [modal, setModal] = useState<"profile" | "connect" | null>(null);
  const [note, setNote] = useState("");
  const chatId = useRef(crypto.randomUUID());
  const end = useRef<HTMLDivElement>(null);
  const mic = useMic((t, final) => {
    setDraft(t);
    if (!final || !t) return;
    if (busy) return setNote("Genie is still answering. Press Send when it is done.");
    setVoice(true); send(t, true);
  }, setNote);

  useEffect(() => { api<Cart>("/cart").then(setCart, () => {}); }, [user]);
  useEffect(() => {
    api<Order[]>("/orders").then(setOrders, () => {});
    const es = new EventSource("/api/orders/stream");
    es.onmessage = (e) => showOrder(JSON.parse(e.data));
    return () => es.close();
  }, []);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [items]);

  const showOrder = (o: Order) => {
    setOrders((all) => [o, ...all.filter((x) => x.order_id !== o.order_id)]);
    setItems((all) => all.some((i) => i.kind === "order" && i.order.order_id === o.order_id)
      ? all.map((i) => (i.kind === "order" && i.order.order_id === o.order_id ? { kind: "order", order: o } : i))
      : [...all, { kind: "order", order: o }]);
  };
  const editGenie = (fn: (g: Extract<Item, { kind: "genie" }>) => Partial<Extract<Item, { kind: "genie" }>>) =>
    setItems((all) => { const i = all.findLastIndex((x) => x.kind === "genie"); return all.map((x, n) => (n === i ? { ...x, ...fn(x as any) } as Item : x)); });

  async function send(text: string, spoken = voice) {
    if (!text.trim() || busy) return;
    setBusy(true); setDraft(""); setNote("");
    setItems((all) => [...all, { kind: "user", text }, { kind: "genie", text: "", tools: [], live: true }]);
    let reply = "";
    try {
      await chat(chatId.current, text, (e) => {
        if (e.type === "text") { reply += e.delta; editGenie((g) => ({ text: g.text + e.delta })); }
        else if (e.type === "tool_start") editGenie((g) => ({ tools: [...g.tools, e] }));
        else if (e.type === "tool_end") editGenie((g) => ({ tools: g.tools.map((t) => (t.id === e.id ? { ...t, ...e, name: t.name } : t)) }));
        else if (e.type === "cart") setCart(e.cart);
        else if (e.type === "preview") editGenie(() => ({ preview: e.preview }));
        else if (e.type === "second_confirmation") editGenie(() => ({ second: e.total }));
        else if (e.type === "order") showOrder(e.order);
        else if (e.type === "error") editGenie(() => ({ error: e.message }));
      });
      if (spoken) speak(reply);
    } catch (e) { editGenie(() => ({ error: (e as Error).message })); }
    editGenie(() => ({ live: false }));
    setBusy(false);
  }
  const setQty = (dish_id: string, quantity: number) =>
    api<Cart>("/cart/items", "POST", { dish_id, quantity, mode: "set" }).then((c) => { setCart(c); setNote("Cart changed. Ask Genie for a new preview."); }, (e) => setNote(e.message));

  const active = orders.find((o) => !["DELIVERED", "CANCELLED"].includes(o.status));
  const lastGenie = items.findLastIndex((i) => i.kind === "genie");
  const ordered = items.findLastIndex((i) => i.kind === "order");

  return <div className="app">
    <header className="top"><Logo /><nav>
      <button onClick={() => setModal("connect")}>Connect an assistant</button>
      <button onClick={() => setModal("profile")}>Profile</button>
      <button onClick={() => api("/auth/logout", "POST").finally(() => setUser(null))}>Log out</button></nav></header>

    <main className="chat">
      <div className="feed" aria-live="polite">
        {!items.length && <section className="hello"><h1>What are you in the mood for, {user.name.split(" ")[0]}?</h1>
          <p>{user.diet === "nonveg" ? "Any diet" : user.diet === "jain" ? "Jain" : user.diet === "veg" ? "Vegetarian" : "Vegetarian and egg"} in {user.city}{user.allergens.length ? `. Never with ${user.allergens.map((a) => a.replace("_", " ")).join(", ")}` : ""}.</p>
          <div className="ideas">{ideas().map((t) => <button key={t} onClick={() => send(t)}>{t}</button>)}</div></section>}

        {items.map((it, i) => it.kind === "user" ? <p key={i} className="me">{it.text}</p>
          : it.kind === "order" ? <section key={i} className="card order"><h3>{it.order.restaurant.name}</h3><p className="muted">{it.order.items.map((x) => `${x.quantity} × ${x.name}`).join(", ")}. ₹{it.order.total}</p><Tracker order={it.order} /></section>
          : <article key={i} className="genie">
            {it.tools.length > 0 && <details className="trace" open={it.live}><summary>{it.tools.length} {it.tools.length === 1 ? "step" : "steps"}</summary>
              <ul>{it.tools.map((t) => <li key={t.id} className={t.ok === false ? "bad" : ""}><b>{t.ok === false ? "Stopped" : TOOL[t.name] ?? t.name}</b> {t.summary ?? "working…"}
                <code>{t.name}({Object.entries(t.args).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(", ")}){t.ms != null && ` · ${t.ms} ms`}</code></li>)}</ul></details>}
            {it.text ? <p className="say">{it.text}</p> : it.live && !it.error && <p className="muted">Genie is thinking…</p>}
            {it.preview && <section className="card preview"><h3>{it.preview.restaurant!.name}</h3>
              <ul>{it.preview.items.map((x) => <li key={x.dish_id}><VegMark type={x.veg_type} /><span>{x.quantity} × {x.name}</span><b>₹{x.line_total}</b></li>)}</ul>
              <p className="total"><span>About {it.preview.eta_minutes} min to {it.preview.delivery_address}</span><b>₹{it.preview.total}</b></p>
              {it.preview.over_budget && <p className="warn">This is above your usual budget of ₹{it.preview.budget}.</p>}
              {i === lastGenie && ordered < i && !it.live && <div className="row"><button className="primary" disabled={busy} onClick={() => send("yes")}>Yes, order it</button></div>}</section>}
            {it.second && i === lastGenie && ordered < i && <section className="card preview"><p className="warn">₹{it.second} is a large order. Nothing has been placed yet.</p><button className="primary" disabled={busy} onClick={() => send("yes")}>Yes, order for ₹{it.second}</button></section>}
            {it.error && <p className="error" role="alert">{it.error}</p>}
          </article>)}
        <div ref={end} />
      </div>
      {note && <p className="note" role="status">{note}</p>}
      {mic.mics.length > 1 && !mic.listening && <label className="note">Microphone <select value={mic.micId} onChange={(e) => mic.chooseMic(e.target.value)}>
        <option value="">Browser default</option>{mic.mics.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}</select></label>}
      <form className="ask" onSubmit={(e) => { e.preventDefault(); send(draft); }}>
        <input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={mic.listening ? "Listening… speak now" : "Spicy, under ₹300, in 30 minutes"} aria-label="Message Genie" maxLength={1000} autoFocus />
        {canListen && <button type="button" className={mic.listening ? "icon on" : "icon"} aria-label={mic.listening ? "Stop listening" : "Speak your order"} aria-pressed={mic.listening} onClick={() => { setNote(""); mic.toggle(); }}>
          <svg viewBox="0 0 24 24" width="20" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor" /><path d="M6 11a6 6 0 0 0 12 0M12 17v4" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" /></svg></button>}
        <button className="primary" disabled={busy || !draft.trim()}>Send</button>
      </form>
    </main>

    <aside>
      <section className="cart"><h2>Your cart</h2>
        {cart?.items.length ? <><p className="muted">{cart.restaurant!.name}</p>
          <ul>{cart.items.map((i) => <li key={i.dish_id}><VegMark type={i.veg_type} /><span>{i.name}<small>₹{i.unit_price}</small></span>
            <span className="qty"><button aria-label={`One less ${i.name}`} disabled={busy} onClick={() => setQty(i.dish_id, i.quantity - 1)}>−</button>{i.quantity}<button aria-label={`One more ${i.name}`} disabled={busy} onClick={() => setQty(i.dish_id, i.quantity + 1)}>+</button></span></li>)}</ul>
          <p className="total"><span>About {cart.eta_minutes} min</span><b>₹{cart.total}</b></p>{cart.over_budget && <p className="warn">Above your usual ₹{cart.budget}.</p>}
          <button className="primary" disabled={busy} onClick={() => send("Show me the order preview")}>Preview order</button></>
          : <p className="muted">Empty. Tell Genie what you feel like.</p>}</section>
      {active && <section><h2>On its way</h2><p className="muted">{active.restaurant.name}, ₹{active.total}</p><Tracker order={active} />
        {["PLACED", "ACCEPTED"].includes(active.status) && <button className="link" onClick={() => api<Order>(`/orders/${active.order_id}/cancel`, "POST").then(showOrder, (e) => setNote(e.message))}>Cancel this order</button>}</section>}
      <label className="chip"><input type="checkbox" checked={voice} onChange={(e) => { setVoice(e.target.checked); if (!e.target.checked) window.speechSynthesis?.cancel(); }} />Read replies aloud</label>
    </aside>
    {modal === "profile" && <ProfileModal user={user} onSaved={setUser} onClose={() => setModal(null)} />}
    {modal === "connect" && <ConnectModal onClose={() => setModal(null)} />}
  </div>;
}
