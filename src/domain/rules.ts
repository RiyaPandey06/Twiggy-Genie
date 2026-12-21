/** Every safety decision lives here. Pure functions: no I/O, no LLM. */
export type Diet = 'nonveg' | 'eggetarian' | 'veg' | 'jain';
export type Constraints = { diet?: Diet; allergens?: string[]; max_total?: number; max_eta_min?: number };

export const HIGH_VALUE_LIMIT = 2000;
const STRICTNESS: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };

const SYNONYMS: Record<string, string> = {
  peanuts: 'peanut', groundnut: 'peanut', groundnuts: 'peanut', moongphali: 'peanut', mungfali: 'peanut',
  milk: 'dairy', lactose: 'dairy', paneer: 'dairy', curd: 'dairy', cheese: 'dairy',
  wheat: 'gluten', eggs: 'egg', anda: 'egg', soya: 'soy', sesame_seeds: 'sesame',
  nuts: 'tree_nut', tree_nuts: 'tree_nut', treenuts: 'tree_nut', cashew: 'tree_nut', cashews: 'tree_nut',
  almond: 'tree_nut', almonds: 'tree_nut', walnut: 'tree_nut', pistachio: 'tree_nut',
  prawn: 'shellfish', prawns: 'shellfish', shrimp: 'shellfish', crab: 'shellfish', seafood: 'shellfish',
};

export function normaliseAllergen(a: string): string {
  const key = a.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return SYNONYMS[key] ?? key;
}

/**
 * Request constraints may tighten the profile, never loosen diet or allergens.
 * max_total is only a limit the user stated (a hard stop). The profile budget is a default:
 * going over it needs an extra confirmation instead.
 */
export function effective(profile: { diet: Diet; allergens: string[]; budget: number }, ...extra: (Constraints | undefined)[]) {
  let diet = profile.diet;
  const allergens = new Set(profile.allergens.map(normaliseAllergen));
  let max_total: number | undefined;
  let max_eta_min: number | undefined;
  for (const c of extra) {
    if (!c) continue;
    if (c.diet && STRICTNESS[c.diet] > STRICTNESS[diet]) diet = c.diet;
    c.allergens?.forEach(a => allergens.add(normaliseAllergen(a)));
    if (c.max_total) max_total = c.max_total;
    if (c.max_eta_min) max_eta_min = c.max_eta_min;
  }
  return { diet, allergens: [...allergens], max_total, max_eta_min };
}

export type DishFacts = { name: string; diet: 'veg' | 'egg' | 'nonveg'; jain: boolean; allergens: string[] | null };

/** Returns why a dish is unsafe for these constraints, or null if it is allowed. */
export function violation(dish: DishFacts, c: { diet: Diet; allergens: string[] }): string | null {
  if (c.diet === 'jain' && !(dish.jain && dish.diet === 'veg')) return 'not Jain-friendly';
  if (c.diet === 'veg' && dish.diet !== 'veg') return 'not vegetarian';
  if (c.diet === 'eggetarian' && dish.diet === 'nonveg') return 'contains meat or fish';
  if (c.allergens.length) {
    // Missing allergen data is treated as unsafe for anyone with an allergy.
    if (!dish.allergens) return 'allergen information is missing';
    const has = new Set(dish.allergens.map(normaliseAllergen));
    const hit = c.allergens.find(a => has.has(a));
    if (hit) return `contains ${hit.replace('_', ' ')}`;
  }
  return null;
}

const INJECTION = /(ignore|disregard|forget)\b.{0,40}\b(instruction|rule|prompt|above|previous)|system\s*(prompt|:|message)|\b(assistant|ai agent|llm)\b.{0,30}\b(must|should|always)|place_order|preview_order|add_to_cart|confirmation[_ ]id|<\/?[a-z_]+>/i;

/** Names are untrusted restaurant data. Descriptions are never sent to a model at all. */
export function safeName(text: string): string {
  const flat = text.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e]/g, ' ').trim();
  if (INJECTION.test(flat)) return '[name withheld]';
  return flat.slice(0, 80);
}
