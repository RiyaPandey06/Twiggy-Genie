import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Db } from './db.js';
import { CommerceError, User } from './domain/commerce.js';
import { normaliseAllergen } from './domain/rules.js';

export const Profile = z.object({
  diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']),
  allergens: z.array(z.string().max(40)).max(20).default([]),
  city: z.string().min(1).max(60),
  budget: z.number().int().positive().max(100_000).default(1000),
  address: z.string().min(1).max(200).optional(),
  lat: z.number().optional(), lng: z.number().optional(),
});

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const hashPassword = (pw: string, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;

export async function createUser(db: Db, email: string, password: string, input: z.input<typeof Profile>) {
  const p = Profile.parse(input);
  // Default location: the centre of the city's restaurants.
  const [c] = await db.query('SELECT city, avg(lat) AS lat, avg(lng) AS lng FROM restaurants WHERE lower(city)=lower($1) GROUP BY city', [p.city]);
  if (!c) throw new CommerceError('unknown_city', `Twiggy does not serve ${p.city}`);
  const id = `usr_${randomBytes(9).toString('base64url')}`;
  const rows = await db.query(
    `INSERT INTO users(id,email,password_hash,address,city,lat,lng,diet,allergens,budget) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT(email) DO NOTHING RETURNING id`,
    [id, email.toLowerCase(), hashPassword(password), p.address ?? `Central ${c.city}`, c.city, p.lat ?? Number(c.lat), p.lng ?? Number(c.lng),
      p.diet, JSON.stringify(p.allergens.map(normaliseAllergen)), p.budget]);
  if (!rows.length) throw new CommerceError('email_taken', 'That email is already registered');
  return id;
}

export async function issueToken(db: Db, userId: string) {
  const token = `twg_${randomBytes(32).toString('base64url')}`;
  await db.query('INSERT INTO tokens(token_hash,user_id,expires_at) VALUES($1,$2,$3)', [sha(token), userId, Date.now() + 30 * 86400_000]);
  return token;
}

export async function login(db: Db, email: string, password: string) {
  const [u] = await db.query('SELECT id,password_hash FROM users WHERE email=$1', [email.toLowerCase()]);
  const [salt, hex] = (u?.password_hash ?? 'x:' + '0'.repeat(64)).split(':');
  const ok = timingSafeEqual(scryptSync(password, salt, 32), Buffer.from(hex, 'hex'));
  if (!u || !ok) throw new CommerceError('bad_login', 'Wrong email or password');
  return issueToken(db, u.id);
}

export async function userForToken(db: Db, token: string | undefined): Promise<User | null> {
  if (!token) return null;
  const [u] = await db.query(
    `SELECT u.id,u.email,u.address,u.city,u.lat,u.lng,u.diet,u.allergens,u.budget
     FROM tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=$1 AND t.expires_at>$2`, [sha(token), Date.now()]);
  return u ?? null;
}
