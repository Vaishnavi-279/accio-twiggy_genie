import pg from "pg";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { config } from "./config.ts";

/** Anything that can run SQL: the pool, or one open transaction. */
export interface Queryable {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const SCHEMA = `
create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  email text unique not null,
  password_hash text,                      -- null for eval users: they can only use a token
  name text not null,
  diet text not null check (diet in ('veg','jain','eggetarian','nonveg')),
  allergens jsonb not null default '[]',
  city text not null,
  address text not null,
  lat double precision not null,
  lng double precision not null,
  budget int check (budget > 0),
  created_at timestamptz not null default now()
);
create table if not exists tokens (
  token_hash text primary key,             -- sha256 of the token; the token itself is never stored
  user_id uuid not null references users(id) on delete cascade,
  kind text not null check (kind in ('web','mcp','eval')),
  expires_at timestamptz not null
);
create table if not exists restaurants (
  id text primary key, name text not null, city text not null, cuisine text not null,
  description text not null, lat double precision not null, lng double precision not null,
  rating double precision not null, open_hours text not null, is_open boolean not null, price_band int not null
);
create index if not exists restaurants_city on restaurants(city);
create table if not exists dishes (
  id text primary key, restaurant_id text not null references restaurants(id),
  name text not null, veg_type text not null check (veg_type in ('veg','egg','nonveg')),
  jain_friendly boolean not null, spice_level int not null, allergens jsonb not null,
  price int not null, prep_minutes int not null, rating double precision not null
);
create index if not exists dishes_restaurant on dishes(restaurant_id);
create table if not exists cart_items (
  user_id uuid not null references users(id) on delete cascade,
  dish_id text not null references dishes(id),
  quantity int not null check (quantity between 1 and 50),
  added_at timestamptz not null default now(),
  primary key (user_id, dish_id)
);
create table if not exists orders (
  id text primary key,
  user_id uuid not null references users(id) on delete cascade,
  restaurant_id text not null references restaurants(id),
  total int not null, eta_minutes int not null, address text not null,
  status text not null, placed_at timestamptz not null default now()
);
create index if not exists orders_user on orders(user_id, placed_at desc);
create table if not exists order_items (
  order_id text not null references orders(id) on delete cascade,
  dish_id text not null references dishes(id),
  name text not null, quantity int not null, unit_price int not null,
  primary key (order_id, dish_id)
);
create table if not exists order_events (
  order_id text not null references orders(id) on delete cascade,
  status text not null, at timestamptz not null default now(),
  primary key (order_id, status)
);
create table if not exists confirmations (
  id text primary key,
  user_id uuid not null references users(id) on delete cascade,
  cart_fingerprint text not null,          -- the exact cart the user was shown
  exclude_allergens jsonb not null,
  total int not null,
  stage int not null,                      -- 2 = the second yes, needed above the high-value limit
  expires_at timestamptz not null,
  used_at timestamptz
);
create table if not exists chat_sessions (
  id text not null,
  user_id uuid not null references users(id) on delete cascade,
  state jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);
`;

function openPostgres(url: string): Db {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  pool.on("error", (e) => console.error("idle db client error", e.message));
  return {
    query: async (sql, params) => (await pool.query(sql, params as any[])).rows,
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const out = await fn({ query: async (s, p) => (await client.query(s, p as any[])).rows as any });
        await client.query("commit");
        return out;
      } catch (e) {
        await client.query("rollback").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function openEmbedded(dir: string): Promise<Db> {
  const lite = await PGlite.create(dir);
  return {
    query: async (sql, params) => (await lite.query(sql, params as any[])).rows as any,
    tx: (fn) => lite.transaction((t) => fn({ query: async (s, p) => (await t.query(s, p as any[])).rows as any })) as any,
    close: () => lite.close(),
  };
}

/** Opens the database, creates tables and loads the dataset if it is not there yet. */
export async function openDb(opts: { url?: string; dir?: string } = {}): Promise<Db> {
  const url = opts.url ?? config.databaseUrl;
  const db = url ? openPostgres(url) : await openEmbedded(opts.dir ?? config.pgliteDir);
  for (const stmt of SCHEMA.split(/;\s*\n/)) if (stmt.trim()) await db.query(stmt);
  await seed(db);
  return db;
}

async function seed(db: Db) {
  const [{ n }] = await db.query<{ n: number }>("select count(*)::int n from dishes");
  if (n > 0) return;
  const read = (f: string) => readFileSync(new URL(`../../data/${f}`, import.meta.url), "utf8");
  await db.tx(async (q) => {
    await q.query(
      `insert into restaurants select * from jsonb_to_recordset($1::jsonb) as r(
        id text, name text, city text, cuisine text, description text, lat double precision, lng double precision,
        rating double precision, open_hours text, is_open boolean, price_band int) on conflict do nothing`,
      [read("restaurants.json")],
    );
    await q.query(
      `insert into dishes select * from jsonb_to_recordset($1::jsonb) as d(
        id text, restaurant_id text, name text, veg_type text, jain_friendly boolean, spice_level int,
        allergens jsonb, price int, prep_minutes int, rating double precision) on conflict do nothing`,
      [read("dishes.json")],
    );
  });
  console.log("seeded restaurants and dishes");
}
