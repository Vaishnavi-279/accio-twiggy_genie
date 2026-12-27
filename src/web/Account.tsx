import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { CITIES as CENTRES, distanceKm, MAX_KM_FROM_CENTRE } from "../server/domain/rules.ts";
import { api, type Profile } from "./api.ts";

const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
const DIETS = [["veg", "Vegetarian"], ["jain", "Jain"], ["eggetarian", "Vegetarian + egg"], ["nonveg", "Non-vegetarian"]];
const ALLERGENS = [["peanut", "Peanut"], ["tree_nut", "Tree nuts"], ["dairy", "Dairy"], ["gluten", "Gluten"], ["soy", "Soy"], ["egg", "Egg"], ["shellfish", "Shellfish"]];

export const Logo = () => (
  <span className="logo"><svg viewBox="0 0 32 32" aria-hidden="true"><path d="M6 26C6 12 14 5 27 5c0 13-7 21-19 20" fill="currentColor" /><path d="M5 28C9 20 14 15 20 12" stroke="#fff" strokeWidth="2" fill="none" /></svg>Twiggy Genie</span>
);

const LOCATION_ERRORS: Record<number, string> = {
  1: "Location access is blocked. Allow location for this site in your browser settings, then try again.",
  2: "Your device could not find its location. Check that location is turned on in your device settings.",
  3: "Finding your location took too long. Please try again.",
};

function ProfileFields({ user }: { user?: Profile }) {
  const [at, setAt] = useState<{ lat: number; lng: number } | null>(null);
  const [locating, setLocating] = useState(false), [locationError, setLocationError] = useState("");
  const [city, setCity] = useState(user?.city ?? CITIES[0]);
  const km = at ? Math.round(distanceKm(at, CENTRES[city])) : 0;
  const tooFar = km > MAX_KM_FROM_CENTRE; // then it is not sent, so the rest of the profile can still be saved
  const locate = () => {
    setLocating(true); setLocationError("");
    navigator.geolocation.getCurrentPosition(
      (p) => { setAt({ lat: p.coords.latitude, lng: p.coords.longitude }); setLocating(false); },
      (e) => { setLocationError(`${LOCATION_ERRORS[e.code] ?? "Could not get your location."} You can still save without it.`); setLocating(false); },
      { timeout: 15_000, maximumAge: 60_000 });
  };
  return <>
    <label>Name<input name="name" required maxLength={80} defaultValue={user?.name} autoComplete="name" /></label>
    <div className="row">
      <label>City<select name="city" value={city} onChange={(e) => setCity(e.target.value)}>{CITIES.map((c) => <option key={c}>{c}</option>)}</select></label>
      <label>Usual budget (₹)<input name="budget" type="number" min={50} max={100000} placeholder="No limit" defaultValue={user?.budget ?? ""} /></label>
    </div>
    <label>Delivery address<input name="address" required minLength={3} defaultValue={user?.address} autoComplete="street-address" /></label>
    {navigator.geolocation && <button type="button" className="link" disabled={locating} onClick={locate}>
      {locating ? "Finding your location…" : at && !tooFar ? "Exact location added. Save to use it" : "Use my exact location for better delivery times"}</button>}
    {locationError && <p className="error" role="alert">{locationError}</p>}
    {tooFar && <p className="warn" role="alert">Your device says you are about {km} km from {city}, so this location will not be used. Computers often get this wrong; a phone is more accurate. You can still save your profile.</p>}
    {at && !tooFar && <><input type="hidden" name="lat" value={at.lat} /><input type="hidden" name="lng" value={at.lng} /></>}
    <label>Diet<select name="diet" defaultValue={user?.diet}>{DIETS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
    <fieldset><legend>Allergies. Genie will never add these.</legend>
      <div className="chips">{ALLERGENS.map(([v, l]) => <label key={v} className="chip"><input type="checkbox" name="allergens" value={v} defaultChecked={user?.allergens.includes(v)} />{l}</label>)}</div>
    </fieldset>
  </>;
}

function readForm(f: HTMLFormElement) {
  const d = new FormData(f);
  const { allergens: _, budget, lat, lng, ...rest } = Object.fromEntries(d) as Record<string, string>;
  return { ...rest, allergens: d.getAll("allergens"), budget: budget ? Number(budget) : null, ...(lat ? { lat: Number(lat), lng: Number(lng) } : {}) };
}

function useSubmit(run: (f: HTMLFormElement) => Promise<void>) {
  const [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); setBusy(true); setError("");
    try { await run(e.currentTarget); } catch (x) { setError((x as Error).message); } finally { setBusy(false); }
  };
  return { onSubmit, busy, error: error && <p className="error" role="alert">{error}</p> };
}

export function AuthPage({ onDone }: { onDone: (u: Profile) => void }) {
  const [mode, setMode] = useState<"signup" | "login">("signup");
  const f = useSubmit(async (form) => onDone(await api<Profile>(`/auth/${mode}`, "POST", readForm(form))));
  return <main className="auth">
    <section className="pitch"><Logo /><h1>Say what you feel like eating.</h1>
      <p>Genie finds it, checks it against your diet and allergies, and orders only when you say yes.</p></section>
    <form onSubmit={f.onSubmit} className="card">
      <h2>{mode === "signup" ? "Create your account" : "Log in"}</h2>
      <label>Email<input name="email" type="email" required autoComplete="email" /></label>
      <label>Password<input name="password" type="password" required minLength={8} autoComplete={mode === "signup" ? "new-password" : "current-password"} /></label>
      {mode === "signup" && <ProfileFields />}
      {f.error}
      <button className="primary" disabled={f.busy}>{mode === "signup" ? "Create account" : "Log in"}</button>
      <button type="button" className="link" onClick={() => setMode(mode === "signup" ? "login" : "signup")}>{mode === "signup" ? "I already have an account" : "Create an account"}</button>
    </form>
  </main>;
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} onClose={onClose}><header><h2>{title}</h2><button aria-label="Close" className="icon" onClick={() => ref.current?.close()}>✕</button></header>{children}</dialog>;
}

export function ProfileModal({ user, onSaved, onClose }: { user: Profile; onSaved: (u: Profile) => void; onClose: () => void }) {
  const f = useSubmit(async (form) => { onSaved(await api<Profile>("/me", "PUT", readForm(form))); onClose(); });
  return <Modal title="Your profile" onClose={onClose}><form onSubmit={f.onSubmit}><ProfileFields user={user} />{f.error}<button className="primary" disabled={f.busy}>Save profile</button></form></Modal>;
}

export function ConnectModal({ onClose }: { onClose: () => void }) {
  const [token, setToken] = useState(""), [error, setError] = useState("");
  const url = `${location.origin}/mcp`;
  const json = JSON.stringify({ mcpServers: { twiggy: { url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
  return <Modal title="Order from your own assistant" onClose={onClose}>
    <p>Twiggy is an MCP server, so Cursor, Claude and other assistants can order for you. Your diet and allergy rules still apply there.</p>
    {token ? <><p>Copy this now, the token is shown only once. It works for 90 days. Anyone who has it can order as you.</p><pre>{json}</pre>
      <button className="primary" onClick={() => navigator.clipboard.writeText(json)}>Copy settings</button></>
      : <button className="primary" onClick={() => api<{ token: string }>("/mcp-token", "POST").then((r) => setToken(r.token), (e) => setError(e.message))}>Create a token</button>}
    {error && <p className="error">{error}</p>}
  </Modal>;
}
