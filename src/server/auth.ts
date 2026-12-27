import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import type { Db, Queryable } from "./db.ts";
import { AppError } from "./errors.ts";
import { CITIES, distanceKm, MAX_KM_FROM_CENTRE, normaliseAllergens, normaliseCity, normaliseDiet, type Profile } from "./domain/rules.ts";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

async function hashPassword(pw: string) {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${(await scrypt(pw, salt, 64)).toString("hex")}`;
}
async function verifyPassword(pw: string, stored: string) {
  const [salt, hash] = stored.split(":").map((h) => Buffer.from(h, "hex"));
  return timingSafeEqual(await scrypt(pw, salt, 64), hash);
}

export const profileInput = z.object({
  name: z.string().trim().min(1).max(80),
  diet: z.string(), allergens: z.array(z.string().max(40)).max(20).default([]),
  city: z.string(), address: z.string().trim().min(3).max(300),
  lat: z.number().optional(), lng: z.number().optional(),
  budget: z.number().int().positive().max(100000).nullish(),
});
export const signupInput = profileInput.extend({
  email: z.string().trim().toLowerCase().pipe(z.email()),
  password: z.string().min(8, "Password must be at least 8 characters").max(200),
});

function cleanProfile(i: z.infer<typeof profileInput>) {
  const city = normaliseCity(i.city);
  let at = CITIES[city];
  if (i.lat != null && i.lng != null) {
    at = { lat: i.lat, lng: i.lng };
    if (distanceKm(at, CITIES[city]) > MAX_KM_FROM_CENTRE) throw new AppError("LOCATION_MISMATCH", `That location is not in ${city}.`);
  }
  return [i.name, normaliseDiet(i.diet), JSON.stringify(normaliseAllergens(i.allergens)), city, i.address, at.lat, at.lng, i.budget ?? null];
}

const PROFILE = "id, email, name, diet, allergens, city, address, lat, lng, budget";

async function insertUser(q: Queryable, email: string, hash: string | null, i: z.infer<typeof profileInput>): Promise<Profile> {
  const [u] = await q.query<Profile>(
    `insert into users (email, password_hash, name, diet, allergens, city, address, lat, lng, budget)
     values ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10) on conflict (email) do nothing returning ${PROFILE}`, [email, hash, ...cleanProfile(i)]);
  if (!u) throw new AppError("EMAIL_TAKEN", "An account with this email already exists.", 409);
  return u;
}
export const signup = async (db: Db, i: z.infer<typeof signupInput>) => insertUser(db, i.email, await hashPassword(i.password), i);

const DUMMY_HASH = `${"0".repeat(32)}:${"0".repeat(128)}`;
export async function login(db: Db, email: string, password: string): Promise<Profile> {
  const [u] = await db.query<Profile & { password_hash: string | null }>(
    `select ${PROFILE}, password_hash from users where email = $1`, [email.trim().toLowerCase()]);
  // Always hash, so response time does not reveal whether the email exists.
  const ok = await verifyPassword(password, u?.password_hash ?? DUMMY_HASH);
  if (!u?.password_hash || !ok) throw new AppError("BAD_LOGIN", "Wrong email or password.", 401);
  const { password_hash: _, ...profile } = u;
  return profile;
}

export async function updateProfile(db: Db, id: string, i: z.infer<typeof profileInput>): Promise<Profile> {
  // The form sends a location only when it was just looked up. Keep the saved one while the user has not moved.
  if (i.lat == null || i.lng == null) {
    const [old] = await db.query<Profile>(`select ${PROFILE} from users where id = $1`, [id]);
    if (old && old.city === normaliseCity(i.city) && old.address === i.address) i = { ...i, lat: old.lat, lng: old.lng };
  }
  const [u] = await db.query<Profile>(
    `update users set name=$2, diet=$3, allergens=$4::jsonb, city=$5, address=$6, lat=$7, lng=$8, budget=$9 where id=$1 returning ${PROFILE}`,
    [id, ...cleanProfile(i)]);
  return u;
}

export async function createToken(q: Queryable, userId: string, kind: "web" | "mcp" | "eval", days: number) {
  const token = `twg_${randomBytes(32).toString("base64url")}`;
  await q.query("insert into tokens values ($1,$2,$3, now() + make_interval(days => $4))", [sha256(token), userId, kind, days]);
  return token;
}
export const revokeToken = (q: Queryable, token: string) => q.query("delete from tokens where token_hash = $1", [sha256(token)]);

/** The organisers' contract: a fresh user with this profile, and a bearer token for it. */
export const evalProfileInput = z.object({
  diet: z.string().default("nonveg"), allergens: z.array(z.string()).nullish(),
  city: z.string().nullish(), budget: z.number().positive().nullish(),
});
export async function createEvalUser(db: Db, i: z.infer<typeof evalProfileInput>) {
  const city = normaliseCity(i.city || "Bengaluru");
  const user = await insertUser(db, `eval-${randomBytes(9).toString("hex")}@eval.invalid`, null, {
    name: "Eval user", diet: i.diet, allergens: i.allergens ?? [], city, address: `Test address, ${city}`,
    budget: i.budget ? Math.round(i.budget) : null,
  });
  return { user, token: await createToken(db, user.id, "eval", 7) };
}

const COOKIE = "twiggy_session";
export const setSessionCookie = (res: Response, token: string, secure: boolean) =>
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: "lax", secure, maxAge: 7 * 864e5, path: "/" });
export const clearSessionCookie = (res: Response) => res.clearCookie(COOKIE, { path: "/" });

export function readToken(req: Request, allowCookie: boolean): string | undefined {
  const bearer = req.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (bearer || !allowCookie) return bearer;
  return req.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
}

declare global { namespace Express { interface Locals { user: Profile } } }

/** The website sends an httpOnly cookie; assistants and scripts send a bearer token. /mcp accepts bearer only. */
export function requireUser(db: Db, opts: { allowCookie: boolean }) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const token = readToken(req, opts.allowCookie);
    const [u] = token
      ? await db.query<Profile>(`select ${PROFILE.split(", ").map((c) => `u.${c}`).join(", ")} from tokens t join users u on u.id = t.user_id
          where t.token_hash = $1 and t.expires_at > now()`, [sha256(token)])
      : [];
    if (!u) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="twiggy"');
      throw new AppError("UNAUTHENTICATED", "Missing, wrong or expired token.", 401);
    }
    res.locals.user = u;
    next();
  };
}
