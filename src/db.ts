import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

export type Db = { query<T = any>(sql: string, params?: unknown[]): Promise<T[]>; close(): Promise<void> };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
  address TEXT NOT NULL, city TEXT NOT NULL, lat DOUBLE PRECISION NOT NULL, lng DOUBLE PRECISION NOT NULL,
  diet TEXT NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens JSONB NOT NULL, budget INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tokens(
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at DOUBLE PRECISION NOT NULL);
CREATE TABLE IF NOT EXISTS restaurants(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, city TEXT NOT NULL, cuisines JSONB NOT NULL,
  lat DOUBLE PRECISION NOT NULL, lng DOUBLE PRECISION NOT NULL, rating DOUBLE PRECISION NOT NULL,
  open_time TEXT, close_time TEXT, is_open BOOLEAN NOT NULL DEFAULT TRUE, description TEXT);
CREATE TABLE IF NOT EXISTS dishes(
  id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id), name TEXT NOT NULL,
  cuisine TEXT, diet TEXT NOT NULL CHECK (diet IN ('veg','egg','nonveg')), jain BOOLEAN NOT NULL,
  spice INTEGER NOT NULL, allergens JSONB, price INTEGER NOT NULL, prep_min INTEGER NOT NULL, rating DOUBLE PRECISION NOT NULL);
CREATE INDEX IF NOT EXISTS dishes_restaurant ON dishes(restaurant_id);
CREATE TABLE IF NOT EXISTS carts(
  user_id TEXT PRIMARY KEY REFERENCES users(id), restaurant_id TEXT REFERENCES restaurants(id),
  items JSONB NOT NULL, constraints JSONB NOT NULL);
CREATE TABLE IF NOT EXISTS confirmations(
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), cart_hash TEXT NOT NULL,
  expires_at DOUBLE PRECISION NOT NULL, used_at DOUBLE PRECISION);
CREATE TABLE IF NOT EXISTS orders(
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  items JSONB NOT NULL, total INTEGER NOT NULL, address TEXT NOT NULL, eta_min INTEGER NOT NULL,
  placed_at DOUBLE PRECISION NOT NULL, cancelled_at DOUBLE PRECISION);
CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id);
`;

/** Postgres when DATABASE_URL is set; otherwise embedded Postgres (PGlite). */
export async function openDb(url = process.env.DATABASE_URL, dir = process.env.PGLITE_DIR): Promise<Db> {
  if (url) {
    const pool = new pg.Pool({ connectionString: url });
    await pool.query(SCHEMA);
    return { query: async (s, p) => (await pool.query(s, p as any[])).rows, close: () => pool.end() };
  }
  const lite = new PGlite(dir);
  await lite.exec(SCHEMA);
  return { query: async (s, p) => (await lite.query(s, p as any[])).rows as any[], close: () => lite.close() };
}
