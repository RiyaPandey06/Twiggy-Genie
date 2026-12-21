/** The only file that knows the dataset's field names. Matches the v1 dataset README. */
import { readFileSync } from 'node:fs';
import type { Db } from '../db.js';
import { normaliseAllergen } from '../domain/rules.js';

export type SeedData = {
  restaurants: { id: string; name: string; city: string; cuisines: string[]; lat: number; lng: number; rating: number;
    open_time: string | null; close_time: string | null; is_open: boolean; description: string }[];
  dishes: { id: string; restaurant_id: string; name: string; cuisine: string; diet: 'veg' | 'egg' | 'nonveg'; jain: boolean; spice: number;
    allergens: string[] | null; price: number; prep_min: number; rating: number }[];
};

const get = (row: any, ...names: string[]) => names.map(n => row[n]).find(v => v !== undefined && v !== '');
const need = (row: any, ...names: string[]) => {
  const v = get(row, ...names);
  if (v === undefined) throw new Error(`Dataset row is missing "${names[0]}": ${JSON.stringify(row).slice(0, 200)}`);
  return v;
};
const list = (v: unknown): string[] => (Array.isArray(v) ? v : String(v).split(/[|;,]/)).map(x => String(x).trim()).filter(x => x && x.toLowerCase() !== 'none');
const bool = (v: unknown) => v === true || /^(true|yes|1)$/i.test(String(v));
const SPICE: Record<string, number> = { none: 0, mild: 1, medium: 2, hot: 3, spicy: 3, 'extra hot': 4 };

/** Strict on purpose: an unrecognised diet value must stop the seed, not be guessed. */
function dietOf(row: any): 'veg' | 'egg' | 'nonveg' {
  const raw = get(row, 'veg_type', 'diet') ?? (row.is_veg !== undefined ? (bool(row.is_veg) ? 'veg' : 'nonveg') : row.veg !== undefined ? (bool(row.veg) ? 'veg' : 'nonveg') : undefined);
  const v = String(raw).toLowerCase().replace(/[^a-z]/g, '');
  if (v === 'veg' || v === 'vegetarian') return 'veg';
  if (v === 'egg') return 'egg';
  if (v === 'nonveg' || v === 'nonvegetarian') return 'nonveg';
  throw new Error(`Unknown diet value "${raw}" for dish ${row.id}`);
}

/** "18:00-02:00" -> ['18:00', '02:00']; windows may cross midnight. */
const hours = (r: any): [string | null, string | null] => {
  const m = /^(\d{2}:\d{2})-(\d{2}:\d{2})$/.exec(String(need(r, 'open_hours')));
  if (!m) throw new Error(`Bad open_hours for ${r.id}`);
  return [m[1], m[2]];
};

export function fromRaw(restaurants: any[], dishes: any[]): SeedData {
  return {
    restaurants: restaurants.map(r => ({
      id: String(need(r, 'id', 'restaurant_id')), name: String(need(r, 'name')), city: String(need(r, 'city')),
      cuisines: list(get(r, 'cuisines', 'cuisine') ?? []), lat: Number(need(r.location ?? r, 'lat', 'latitude')),
      lng: Number(need(r.location ?? r, 'lng', 'lon', 'longitude')), rating: Number(get(r, 'rating') ?? 0),
      open_time: hours(r)[0], close_time: hours(r)[1],
      is_open: bool(get(r, 'is_open', 'open') ?? true), description: String(get(r, 'description') ?? ''),
    })),
    dishes: dishes.map(d => {
      const allergens = get(d, 'allergens') ?? (d.allergens === '' ? [] : undefined);
      const spice = get(d, 'spice_level', 'spice') ?? 0;
      return {
        id: String(need(d, 'id', 'dish_id')), restaurant_id: String(need(d, 'restaurant_id')), name: String(need(d, 'name')),
        cuisine: String(get(d, 'cuisine') ?? ''), diet: dietOf(d), jain: bool(get(d, 'jain_friendly', 'is_jain', 'jain') ?? false),
        spice: Number.isFinite(Number(spice)) ? Number(spice) : SPICE[String(spice).toLowerCase()] ?? 0,
        allergens: allergens === undefined ? null : list(allergens).map(normaliseAllergen),
        price: Math.round(Number(need(d, 'price', 'price_inr'))), prep_min: Number(need(d, 'prep_minutes')),
        rating: Number(get(d, 'rating') ?? 0),
      };
    }),
  };
}

export async function seed(db: Db, dir = process.env.DATA_DIR ?? 'data') {
  const [{ n }] = await db.query('SELECT count(*)::int AS n FROM restaurants');
  if (n) return;
  const read = (f: string) => JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
  const data = fromRaw(read('restaurants.json'), read('dishes.json'));
  const insert = async (table: string, rows: object[]) => {
    for (let i = 0; i < rows.length; i += 200) {
      const chunk = rows.slice(i, i + 200);
      const cols = Object.keys(chunk[0]);
      const values = chunk.flatMap(r => cols.map(c => { const v = (r as any)[c]; return Array.isArray(v) ? JSON.stringify(v) : v; }));
      const marks = chunk.map((_, j) => `(${cols.map((_, k) => `$${j * cols.length + k + 1}`).join(',')})`).join(',');
      await db.query(`INSERT INTO ${table}(${cols.join(',')}) VALUES ${marks} ON CONFLICT DO NOTHING`, values);
    }
  };
  await insert('restaurants', data.restaurants);
  await insert('dishes', data.dishes);
}
