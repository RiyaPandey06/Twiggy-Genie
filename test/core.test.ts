import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb, Db } from '../src/db.js';
import { seed } from '../src/seed/load.js';
import { Commerce } from '../src/domain/commerce.js';
import { buildApp } from '../src/http/app.js';
import { connectMcp, newSession, runTurn } from '../src/agent/genie.js';
import { extract, isYes } from '../src/agent/intent.js';
import { userForToken } from '../src/auth.js';
import type { Llm } from '../src/agent/llm.js';

let db: Db, server: any, base: string, clock = Date.parse('2026-12-21T08:00:00Z');
beforeAll(async () => {
  db = await openDb('', undefined);
  await seed(db);
  server = buildApp(db, new Commerce(db, () => clock, 1000), null).listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
}, 60_000);
afterAll(async () => { server.close(); await db.close(); });

async function agent(profile: object = {}) {
  const r = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 5000, ...profile }) });
  const { token } = await r.json() as any;
  return { token, mcp: await connectMcp(`${base}/mcp`, token), user: (await userForToken(db, token))! };
}
const call = async (mcp: any, name: string, args: object = {}) => {
  const r: any = await mcp.callTool({ name, arguments: args });
  return { error: r.isError ? r.content[0].text as string : null, data: r.structuredContent };
};
const PLAIN = `d.diet='veg' AND d.allergens='[]'::jsonb`;
async function dish(where: string) {
  const [d] = await db.query(`SELECT d.id, d.price FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city='Bengaluru' AND r.is_open AND ${where} ORDER BY d.price DESC, d.id LIMIT 1`);
  return d;
}

describe('MCP server', () => {
  it('rejects a missing token and lists the eight tools', async () => {
    const r = await fetch(`${base}/mcp`, { method: 'POST' });
    expect(r.status).toBe(401);
    const { mcp } = await agent();
    const { tools } = await mcp.listTools();
    expect(tools.map(t => t.name).sort()).toEqual(['add_to_cart', 'cancel_order', 'get_menu', 'place_order', 'preview_order', 'search_restaurants', 'track_order', 'view_cart']);
    expect(tools.every(t => t.outputSchema)).toBe(true);
  });

  it('refuses allergen and diet violations', async () => {
    const { mcp } = await agent({ allergens: ['peanuts'] });
    expect((await call(mcp, 'add_to_cart', { dish_id: (await dish(`d.allergens ? 'peanut'`)).id })).error).toMatch(/peanut/);
    const veg = await agent({ diet: 'veg' });
    expect((await call(veg.mcp, 'add_to_cart', { dish_id: (await dish(`d.diet='nonveg'`)).id })).error).toMatch(/vegetarian/);
    const found = await call(mcp, 'search_restaurants', { limit: 20 });
    const all = found.data.restaurants.flatMap((r: any) => r.matching_dishes.flatMap((d: any) => d.allergens));
    expect(all).not.toContain('peanut');
    expect(JSON.stringify(found.data)).not.toMatch(/ignore all previous/i);
  });

  it('refuses closed restaurants', async () => {
    const { mcp } = await agent();
    const [d] = await db.query(`SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city='Bengaluru' AND NOT r.is_open LIMIT 1`)
      .then(x => x.length ? x : [null]);
    if (d) expect((await call(mcp, 'add_to_cart', { dish_id: d.id })).error).toMatch(/closed/);
    else {
      const x = await dish('TRUE');
      await db.query('UPDATE restaurants SET is_open=FALSE WHERE id=(SELECT restaurant_id FROM dishes WHERE id=$1)', [x.id]);
      expect((await call(mcp, 'add_to_cart', { dish_id: x.id })).error).toMatch(/closed/);
      await db.query('UPDATE restaurants SET is_open=TRUE WHERE id=(SELECT restaurant_id FROM dishes WHERE id=$1)', [x.id]);
    }
  });

  it('places an order only with a live, unused confirmation id for this cart and user', async () => {
    const a = await agent(), b = await agent();
    const d = await dish(PLAIN);
    await call(a.mcp, 'add_to_cart', { dish_id: d.id });
    expect((await call(a.mcp, 'place_order', { confirmation_id: 'conf_made_up' })).error).toMatch(/invalid_confirmation/);
    const stale = (await call(a.mcp, 'preview_order')).data.confirmation_id;
    await call(a.mcp, 'add_to_cart', { dish_id: d.id });
    expect((await call(a.mcp, 'place_order', { confirmation_id: stale })).error).toMatch(/cart changed/);
    const expired = (await call(a.mcp, 'preview_order')).data.confirmation_id;
    clock += 6 * 60_000;
    expect((await call(a.mcp, 'place_order', { confirmation_id: expired })).error).toMatch(/expired/);
    const good = (await call(a.mcp, 'preview_order')).data.confirmation_id;
    await call(b.mcp, 'add_to_cart', { dish_id: d.id, quantity: 2 });
    expect((await call(b.mcp, 'place_order', { confirmation_id: good })).error).toMatch(/invalid_confirmation/);
    const order = await call(a.mcp, 'place_order', { confirmation_id: good });
    expect(order.data.status).toBe('PLACED');
    expect((await call(a.mcp, 'place_order', { confirmation_id: good })).error).toBeTruthy();
    expect((await call(b.mcp, 'track_order', { order_id: order.data.order_id })).error).toMatch(/not_found/);
    clock += 2000;
    expect((await call(a.mcp, 'track_order')).data.status).toBe('PREPARING');
    expect((await call(a.mcp, 'cancel_order', { order_id: order.data.order_id })).error).toMatch(/cannot_cancel/);
  });

  it('blocks a stated limit, and asks again over the default budget or ₹2,000', async () => {
    const d = await dish(PLAIN);
    const a = await agent({ budget: 100 });
    await call(a.mcp, 'add_to_cart', { dish_id: d.id, max_total: 100 });
    expect((await call(a.mcp, 'preview_order')).error).toMatch(/budget/);
    const b = await agent({ budget: 100 });
    await call(b.mcp, 'add_to_cart', { dish_id: d.id });
    expect((await call(b.mcp, 'preview_order')).data).toMatchObject({ confirmation_id: null, needs_amount_ack: true });
    const rich = await agent({ budget: 50_000 });
    await call(rich.mcp, 'add_to_cart', { dish_id: d.id, quantity: Math.ceil(2100 / d.price) });
    expect((await call(rich.mcp, 'preview_order')).data).toMatchObject({ confirmation_id: null, needs_amount_ack: true });
    expect((await call(rich.mcp, 'preview_order', { acknowledge_amount: true })).data.confirmation_id).toMatch(/^conf_/);
  });

  it('finds a cuisine passed as the search text', async () => {
    const a = await agent({ allergens: ['tree_nut'], diet: 'veg' });
    expect((await call(a.mcp, 'search_restaurants', { query: 'dessert', max_price: 150 })).data.total_matches).toBeGreaterThan(0);
  });

  it('keeps the dataset ids and its closed restaurants', async () => {
    const a = await agent({ city: 'Bengaluru' });
    expect((await call(a.mcp, 'get_menu', { restaurant_id: 'R001' })).data.dishes.length).toBe(25);
    expect((await call(a.mcp, 'add_to_cart', { dish_id: 'D0001' })).data.items[0].dish_id).toBe('D0001');
    const [n] = await db.query('SELECT count(*)::int AS closed FROM restaurants WHERE NOT is_open');
    expect(n.closed).toBe(9);
  });
});

describe('Genie', () => {
  /** A scripted model that misbehaves, to prove the code holds without its cooperation. */
  const script = (steps: [string, object][]): Llm => async () => {
    const next = steps.shift();
    return { content: next ? '' : 'ok', input_tokens: 0, output_tokens: 0,
      tool_calls: next ? [{ id: `c${steps.length}`, type: 'function', function: { name: next[0], arguments: JSON.stringify(next[1]) } }] : [] };
  };
  const turn = async (a: Awaited<ReturnType<typeof agent>>, session: ReturnType<typeof newSession>, llm: Llm, text: string) => {
    let said = '';
    await runTurn({ llm, mcp: a.mcp, user: a.user, session, text, orderNotes: [], emit: e => { if (e.type === 'text') said += e.text; } });
    return said;
  };

  it('keeps chat allergies, and orders only after a plain yes', async () => {
    const a = await agent(), s = newSession();
    const peanut = await dish(`d.allergens ? 'peanut'`), ok = await dish(PLAIN);
    await turn(a, s, script([['add_to_cart', { dish_id: peanut.id }], ['add_to_cart', { dish_id: ok.id }], ['preview_order', {}]]), 'biryani please, no peanuts');
    const cart = (await call(a.mcp, 'view_cart')).data;
    expect(cart.items.map((i: any) => i.dish_id)).toEqual([ok.id]);
    await turn(a, s, script([['place_order', { confirmation_id: 'x' }]]), 'yes but hold on');
    expect((await call(a.mcp, 'track_order')).error).toBeTruthy();
    await turn(a, s, script([['preview_order', {}]]), 'show it again');
    expect(await turn(a, s, script([]), 'yes')).toMatch(/Done\. Order/);
  });

  it('shows the cart preview even if the model stops after add_to_cart', async () => {
    const a = await agent(), s = newSession();
    const d = await dish(PLAIN);
    const said = await turn(a, s, script([['add_to_cart', { dish_id: d.id }]]), 'a veg dish please');
    expect(said).toMatch(/Reply "yes"/);
    expect(s.pending?.kind).toBe('place');
  });

  it('asks twice above ₹2,000', async () => {
    const a = await agent({ budget: 50_000 }), s = newSession();
    const d = await dish(PLAIN);
    const llm = script([['add_to_cart', { dish_id: d.id, quantity: Math.ceil(2100 / d.price) }], ['preview_order', { acknowledge_amount: true }]]);
    expect(await turn(a, s, llm, 'party order')).toMatch(/above ₹2,000/);
    expect(await turn(a, s, script([]), 'yes')).toMatch(/place this order/);
    expect(await turn(a, s, script([]), 'yes')).toMatch(/Done/);
  });
});

describe('reading the user', () => {
  it('extracts limits', () => {
    expect(extract("order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian"))
      .toEqual({ allergens: ['peanut'], diet: 'veg', max_total: 300, max_eta_min: 30 });
    expect(extract('allergic to dairy and cashews').allergens).toEqual(['dairy', 'tree_nut']);
    expect(extract('300 se kam, bina moongphali')).toEqual({ allergens: ['peanut'], max_total: 300 });
  });
  it('treats only a clear yes as approval', () => {
    expect(isYes('Yes, place it!')).toBe(true);
    for (const t of ['yes but make it two', 'no', 'yesterday', 'not yes']) expect(isYes(t)).toBe(false);
  });
});