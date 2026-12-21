import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db.js';
import { etaMinutes, isOpen, km } from './geo.js';
import { Constraints, Diet, HIGH_VALUE_LIMIT, effective, safeName, violation } from './rules.js';

export class CommerceError extends Error {
  constructor(public code: string, message: string) { super(message); }
}
const fail = (code: string, message: string): never => { throw new CommerceError(code, message); };

export type User = { id: string; email: string; address: string; city: string; lat: number; lng: number; diet: Diet; allergens: string[]; budget: number };
export type SearchInput = Constraints & {
  cuisine?: string; query?: string; veg_only?: boolean; max_price?: number; min_rating?: number;
  min_spice?: number; max_spice?: number; limit?: number; avoid_allergens?: string[];
};

const STAGES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;
const CONFIRM_TTL_MS = 5 * 60_000;
export type Clock = () => number;

export class Commerce {
  constructor(private db: Db, private now: Clock = Date.now, private stageMs = Number(process.env.SIM_STAGE_SECONDS ?? 20) * 1000) {}

  private constraintsOf(i: SearchInput): Constraints {
    return { diet: i.veg_only && i.diet !== 'jain' ? 'veg' : i.diet, allergens: i.avoid_allergens, max_eta_min: i.max_eta_min };
  }

  private dishView(d: any) {
    return { dish_id: d.id, name: safeName(d.name), price: d.price, diet: d.diet, jain: d.jain, spice: d.spice,
      allergens: (d.allergens ?? []).map(safeName), rating: d.rating, prep_min: d.prep_min };
  }

  private async restaurant(id: string) {
    const [r] = await this.db.query('SELECT * FROM restaurants WHERE id=$1', [id]);
    return r ?? fail('not_found', 'Restaurant not found');
  }

  async search(u: User, i: SearchInput) {
    const c = effective(u, this.constraintsOf(i));
    const rows = await this.db.query('SELECT * FROM restaurants WHERE lower(city)=lower($1) AND rating>=$2', [u.city, i.min_rating ?? 0]);
    const dishes = await this.db.query(
      'SELECT d.* FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE lower(r.city)=lower($1) AND d.price<=$2 AND d.spice BETWEEN $3 AND $4',
      [u.city, i.max_price ?? 1_000_000, i.min_spice ?? 0, i.max_spice ?? 10]);
    const byRestaurant = Map.groupBy(dishes, (d: any) => d.restaurant_id);
    const q = i.query?.toLowerCase(), cuisine = i.cuisine?.toLowerCase();
    const out = [];
    for (const r of rows) {
      if (!isOpen(r, this.now())) continue;
      if (cuisine && !r.cuisines.some((x: string) => x.toLowerCase().includes(cuisine))) continue;
      const dist = km(u.lat, u.lng, r.lat, r.lng);
      // "dessert" or "biryani" may name the restaurant's cuisine rather than a dish.
      const nameHit = q ? [r.name, ...r.cuisines].some((x: string) => x.toLowerCase().includes(q)) : false;
      const ok = (byRestaurant.get(r.id) ?? []).filter((d: any) =>
        !violation(d, c) && (!q || nameHit || d.name.toLowerCase().includes(q)) &&
        (!i.max_eta_min || etaMinutes(d.prep_min, dist) <= i.max_eta_min));
      if (!ok.length) continue;
      ok.sort((a: any, b: any) => b.rating - a.rating || a.price - b.price);
      out.push({ restaurant_id: r.id, name: safeName(r.name), cuisines: r.cuisines.map(safeName), rating: r.rating,
        eta_min: etaMinutes(Math.min(...ok.map((d: any) => d.prep_min)), dist), matching_dishes: ok.slice(0, 3).map((d: any) => this.dishView(d)) });
    }
    out.sort((a, b) => b.rating - a.rating || a.eta_min - b.eta_min);
    return { city: u.city, total_matches: out.length, restaurants: out.slice(0, Math.min(i.limit ?? 5, 20)) };
  }

  async menu(u: User, restaurantId: string, i: SearchInput = {}) {
    const r = await this.restaurant(restaurantId);
    const c = effective(u, this.constraintsOf(i));
    const all = await this.db.query('SELECT * FROM dishes WHERE restaurant_id=$1 ORDER BY rating DESC, id', [r.id]);
    const safe = all.filter((d: any) => !violation(d, c));
    const shown = safe.filter((d: any) => d.price <= (i.max_price ?? Infinity) &&
      (!i.query || d.name.toLowerCase().includes(i.query.toLowerCase())));
    return { restaurant_id: r.id, name: safeName(r.name), open: isOpen(r, this.now()),
      dishes: shown.map((d: any) => this.dishView(d)), hidden_for_diet_or_allergens: all.length - safe.length };
  }

  private async cartRow(u: User) {
    const [row] = await this.db.query('SELECT * FROM carts WHERE user_id=$1', [u.id]);
    return (row ?? { restaurant_id: null, items: [], constraints: {} }) as { restaurant_id: string | null; items: { dish_id: string; quantity: number }[]; constraints: Constraints };
  }

  async addToCart(u: User, i: SearchInput & { dish_id: string; quantity?: number; mode?: 'add' | 'set'; replace_cart?: boolean }) {
    const [d] = await this.db.query('SELECT * FROM dishes WHERE id=$1', [i.dish_id]);
    if (!d) fail('not_found', 'Dish not found');
    const r = await this.restaurant(d.restaurant_id);
    const cart = await this.cartRow(u);
    const merged = effective(u, cart.constraints, this.constraintsOf(i), { max_total: i.max_total });
    const constraints: Constraints = { diet: merged.diet, allergens: merged.allergens,
      max_total: i.max_total ?? cart.constraints.max_total, max_eta_min: merged.max_eta_min };
    const quantity = i.quantity ?? 1, mode = i.mode ?? 'add';
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > 50 || (mode === 'add' && quantity === 0))
      fail('bad_quantity', 'Quantity must be a whole number from 1 to 50 (0 with mode "set" removes)');

    let items = cart.items;
    if (quantity > 0) {
      const why = violation(d, merged);
      if (why) fail('unsafe_dish', `Refused: ${safeName(d.name)} ${why}`);
      if (r.city.toLowerCase() !== u.city.toLowerCase()) fail('wrong_city', `That restaurant does not deliver to ${u.city}`);
      if (!isOpen(r, this.now())) fail('restaurant_closed', `${safeName(r.name)} is closed right now`);
      const eta = etaMinutes(d.prep_min, km(u.lat, u.lng, r.lat, r.lng));
      if (merged.max_eta_min && eta > merged.max_eta_min) fail('too_slow', `ETA ${eta} min is over the ${merged.max_eta_min} min limit`);
      if (cart.restaurant_id && cart.restaurant_id !== r.id && items.length) {
        if (!i.replace_cart) fail('different_restaurant', 'Cart has items from another restaurant. Set replace_cart=true to start over.');
        items = [];
      }
    }
    const existing = items.find(x => x.dish_id === d.id);
    const next = mode === 'set' ? quantity : (existing?.quantity ?? 0) + quantity;
    if (next > 50) fail('bad_quantity', 'At most 50 of one dish');
    items = existing ? items.map(x => (x === existing ? { ...x, quantity: next } : x)) : [...items, { dish_id: d.id, quantity: next }];
    items = items.filter(x => x.quantity > 0);
    const restaurantId = items.length ? (quantity > 0 ? r.id : cart.restaurant_id) : null;
    await this.db.query(
      `INSERT INTO carts(user_id,restaurant_id,items,constraints) VALUES($1,$2,$3,$4)
       ON CONFLICT(user_id) DO UPDATE SET restaurant_id=$2, items=$3, constraints=$4`,
      [u.id, restaurantId, JSON.stringify(items), JSON.stringify(constraints)]);
    return this.viewCart(u);
  }

  /** Re-reads prices and re-checks every rule, so stale carts cannot slip through. */
  async viewCart(u: User) {
    const cart = await this.cartRow(u);
    const c = effective(u, cart.constraints);
    const items = [], problems: string[] = [];
    let prep = 0;
    for (const it of cart.items) {
      const [d] = await this.db.query('SELECT * FROM dishes WHERE id=$1', [it.dish_id]);
      const why = violation(d, c);
      if (why) problems.push(`${safeName(d.name)} ${why}`);
      prep = Math.max(prep, d.prep_min);
      items.push({ dish_id: d.id, name: safeName(d.name), quantity: it.quantity, unit_price: d.price, line_total: d.price * it.quantity });
    }
    const total = items.reduce((s, x) => s + x.line_total, 0);
    let restaurant_name: string | null = null, eta_min: number | null = null;
    if (cart.restaurant_id && items.length) {
      const r = await this.restaurant(cart.restaurant_id);
      restaurant_name = safeName(r.name);
      eta_min = etaMinutes(prep, km(u.lat, u.lng, r.lat, r.lng));
      if (!isOpen(r, this.now())) problems.push(`${restaurant_name} is closed right now`);
      if (c.max_eta_min && eta_min > c.max_eta_min) problems.push(`ETA ${eta_min} min is over the ${c.max_eta_min} min limit`);
      if (c.max_total && total > c.max_total) problems.push(`Total ₹${total} is over the budget of ₹${c.max_total}`);
    }
    return { restaurant_id: items.length ? cart.restaurant_id : null, restaurant_name, items, total, eta_min, problems, stated_limit: c.max_total ?? null };
  }

  private hash(u: User, cart: Awaited<ReturnType<Commerce['viewCart']>>) {
    return createHash('sha256').update(JSON.stringify([cart.restaurant_id, cart.items, u.address, u.diet, u.allergens])).digest('hex');
  }

  async preview(u: User, i: { acknowledge_amount?: boolean; max_total?: number } = {}) {
    if (i.max_total) await this.db.query(
      `UPDATE carts SET constraints = constraints || jsonb_build_object('max_total',$2::int) WHERE user_id=$1`, [u.id, i.max_total]);
    const cart = await this.viewCart(u);
    if (!cart.items.length) fail('empty_cart', 'The cart is empty');
    if (cart.problems.length) fail('cart_blocked', cart.problems.join('; '));
    const base = { ...cart, address: u.address };
    const reasons = [
      ...(cart.total > HIGH_VALUE_LIMIT ? [`above ₹${HIGH_VALUE_LIMIT.toLocaleString('en-IN')}`] : []),
      ...(cart.total > (cart.stated_limit ?? u.budget) ? [`over your default budget of ₹${u.budget}`] : []),
    ];
    if (reasons.length && !i.acknowledge_amount)
      return { ...base, confirmation_id: null, expires_at: null, needs_amount_ack: true, ack_reason: reasons.join(' and '),
        message: `Total ₹${cart.total} is ${reasons.join(' and ')}. Ask the user to confirm the amount, then call preview_order with acknowledge_amount=true.` };
    const id = `conf_${randomBytes(18).toString('base64url')}`;
    const expires = this.now() + CONFIRM_TTL_MS;
    await this.db.query('INSERT INTO confirmations(id,user_id,cart_hash,expires_at) VALUES($1,$2,$3,$4)', [id, u.id, this.hash(u, cart), expires]);
    return { ...base, confirmation_id: id, expires_at: new Date(expires).toISOString(), needs_amount_ack: false, ack_reason: null,
      message: 'Show this to the user and call place_order only after they say yes.' };
  }

  async placeOrder(u: User, confirmationId: string) {
    const cart = await this.viewCart(u);
    if (cart.problems.length) fail('cart_blocked', cart.problems.join('; '));
    // One atomic statement: valid, unexpired, unused, same user, same cart. Then it is spent.
    const used = await this.db.query(
      `UPDATE confirmations SET used_at=$4 WHERE id=$1 AND user_id=$2 AND cart_hash=$3 AND used_at IS NULL AND expires_at>$4 RETURNING id`,
      [confirmationId, u.id, this.hash(u, cart), this.now()]);
    if (!used.length || !cart.items.length) fail('invalid_confirmation', 'Confirmation id is invalid, expired, already used, or the cart changed. Call preview_order again.');
    const id = `ord_${randomBytes(9).toString('base64url')}`;
    await this.db.query('INSERT INTO orders(id,user_id,restaurant_id,items,total,address,eta_min,placed_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [id, u.id, cart.restaurant_id, JSON.stringify(cart.items), cart.total, u.address, cart.eta_min, this.now()]);
    await this.db.query('DELETE FROM carts WHERE user_id=$1', [u.id]);
    return this.track(u, id);
  }

  /** The simulator: status is derived from elapsed time, so it survives restarts. */
  private orderView(o: any) {
    const stage = Math.min(Math.floor(((o.cancelled_at ?? this.now()) - o.placed_at) / this.stageMs), STAGES.length - 1);
    return { order_id: o.id as string, status: o.cancelled_at ? 'CANCELLED' : STAGES[stage], items: o.items, total: o.total as number,
      eta_min: o.eta_min as number, restaurant_name: safeName(o.restaurant_name), placed_at: new Date(o.placed_at).toISOString() };
  }

  async orders(u: User, limit = 10) {
    const rows = await this.db.query(
      'SELECT o.*, r.name AS restaurant_name FROM orders o JOIN restaurants r ON r.id=o.restaurant_id WHERE o.user_id=$1 ORDER BY placed_at DESC LIMIT $2',
      [u.id, limit]);
    return rows.map(o => this.orderView(o));
  }

  async track(u: User, orderId?: string) {
    const list = await this.orders(u, 100);
    return (orderId ? list.find(o => o.order_id === orderId) : list[0]) ?? fail('not_found', 'Order not found');
  }

  async cancel(u: User, orderId: string) {
    const o = await this.track(u, orderId);
    if (!['PLACED', 'ACCEPTED'].includes(o.status)) fail('cannot_cancel', `An order that is ${o.status} cannot be cancelled`);
    await this.db.query('UPDATE orders SET cancelled_at=$3 WHERE id=$1 AND user_id=$2', [orderId, u.id, this.now()]);
    return this.track(u, orderId);
  }
}