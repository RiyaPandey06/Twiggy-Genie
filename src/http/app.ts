import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express, { Request, Response, NextFunction } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z, ZodError } from 'zod';
import type { Db } from '../db.js';
import { createUser, issueToken, login, Profile, userForToken } from '../auth.js';
import { Commerce, CommerceError, User } from '../domain/commerce.js';
import { buildMcpServer } from '../mcp/server.js';
import { connectMcp, newSession, runTurn, Session } from '../agent/genie.js';
import type { Llm } from '../agent/llm.js';

const tokenOf = (req: Request) =>
  req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1] ?? req.headers.cookie?.match(/(?:^|; )session=([^;]+)/)?.[1];

function rateLimit(perMinute: number) {
  const hits = new Map<string, number[]>();
  return (req: Request, res: Response, next: NextFunction) => {
    const recent = (hits.get(req.ip!) ?? []).filter(t => t > Date.now() - 60_000);
    if (recent.length >= perMinute) return res.status(429).json({ error: 'Too many requests' });
    hits.set(req.ip!, [...recent, Date.now()]);
    next();
  };
}

export function buildApp(db: Db, commerce: Commerce, llm: Llm | null) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '32kb' }));
  app.use(express.static(fileURLToPath(new URL('../../public', import.meta.url))));
  const sessions = new Map<string, Session>();
  const busy = new Set<string>();

  const authed = (handler: (req: Request, res: Response, user: User) => Promise<unknown>) =>
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const user = await userForToken(db, tokenOf(req));
        if (!user) return void res.status(401).json({ error: 'Sign in or send a valid bearer token' });
        await handler(req, res, user);
      } catch (e) { next(e); }
    };
  const open = (handler: (req: Request, res: Response) => Promise<unknown>) =>
    (req: Request, res: Response, next: NextFunction) => handler(req, res).catch(next);
  const setSession = (req: Request, res: Response, token: string) =>
    res.cookie('session', token, { httpOnly: true, sameSite: 'strict', secure: req.secure, maxAge: 30 * 86400_000 });

  // ---- MCP (stateless Streamable HTTP; a server is bound to the caller's user) ----
  app.post('/mcp', authed(async (req, res, user) => {
    const server = buildMcpServer(commerce, user);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }));
  app.all('/mcp', (_req, res) => void res.status(405).set('allow', 'POST').json({ error: 'Use POST' }));

  // ---- Auth and profile ----
  const Credentials = z.object({ email: z.string().email(), password: z.string().min(8).max(100) });
  app.post('/api/eval/token', rateLimit(Number(process.env.EVAL_TOKENS_PER_MINUTE ?? 60)), open(async (req, res) => {
    const id = await createUser(db, `eval-${randomBytes(8).toString('hex')}@twiggy.test`, randomBytes(24).toString('hex'), req.body);
    res.json({ token: await issueToken(db, id) });
  }));
  app.post('/api/signup', rateLimit(10), open(async (req, res) => {
    const { email, password } = Credentials.parse(req.body);
    const id = await createUser(db, email, password, Profile.parse(req.body.profile));
    setSession(req, res, await issueToken(db, id));
    res.json({ ok: true });
  }));
  app.post('/api/login', rateLimit(10), open(async (req, res) => {
    const { email, password } = Credentials.parse(req.body);
    setSession(req, res, await login(db, email, password));
    res.json({ ok: true });
  }));
  app.post('/api/logout', authed(async (_req, res, user) => {
    await db.query('DELETE FROM tokens WHERE user_id=$1', [user.id]);
    res.clearCookie('session').json({ ok: true });
  }));
  app.get('/api/me', authed(async (_req, res, user) => res.json(user)));
  app.post('/api/token', authed(async (_req, res, user) => res.json({ token: await issueToken(db, user.id) })));
  app.put('/api/profile', authed(async (req, res, user) => {
    const p = Profile.pick({ diet: true, allergens: true, budget: true, address: true }).parse(req.body);
    await db.query('UPDATE users SET diet=$2, allergens=$3, budget=$4, address=$5 WHERE id=$1',
      [user.id, p.diet, JSON.stringify(p.allergens), p.budget, p.address ?? user.address]);
    res.json({ ok: true });
  }));

  // ---- Commerce REST API (same service layer as MCP) ----
  const num = z.coerce.number().optional();
  const Query = z.object({ cuisine: z.string().optional(), query: z.string().optional(), veg_only: z.enum(['true', 'false']).transform(v => v === 'true').optional(),
    max_price: num, min_rating: num, max_eta_min: num });
  app.get('/api/restaurants', authed(async (req, res, u) => res.json(await commerce.search(u, Query.parse(req.query)))));
  app.get('/api/restaurants/:id/menu', authed(async (req, res, u) => res.json(await commerce.menu(u, req.params.id))));
  app.get('/api/cart', authed(async (_req, res, u) => res.json(await commerce.viewCart(u))));
  app.post('/api/cart', authed(async (req, res, u) => res.json(await commerce.addToCart(u,
    z.object({ dish_id: z.string(), quantity: z.number().int().optional(), mode: z.enum(['add', 'set']).optional(), replace_cart: z.boolean().optional() }).parse(req.body)))));
  app.post('/api/orders/preview', authed(async (req, res, u) => res.json(await commerce.preview(u,
    z.object({ acknowledge_amount: z.boolean().optional() }).parse(req.body)))));
  app.post('/api/orders', authed(async (req, res, u) => res.json(await commerce.placeOrder(u, z.string().parse(req.body.confirmation_id)))));
  app.get('/api/orders', authed(async (_req, res, u) => res.json(await commerce.orders(u))));
  app.post('/api/orders/:id/cancel', authed(async (req, res, u) => res.json(await commerce.cancel(u, req.params.id))));

  const sse = (res: Response) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
    return (e: unknown) => res.write(`data: ${JSON.stringify(e)}\n\n`);
  };

  // ---- Live order tracking ----
  app.get('/api/orders/:id/stream', authed(async (req, res, u) => {
    let order = await commerce.track(u, req.params.id);
    const send = sse(res);
    send(order);
    let last = order.status;
    const timer = setInterval(async () => {
      order = await commerce.track(u, req.params.id);
      if (order.status !== last) send(order);
      last = order.status;
      if (['DELIVERED', 'CANCELLED'].includes(last)) { clearInterval(timer); res.end(); }
    }, 1000);
    res.on('close', () => clearInterval(timer));
  }));

  // ---- Genie chat ----
  app.delete('/api/chat', authed(async (_req, res, u) => { sessions.delete(u.id); await db.query('DELETE FROM carts WHERE user_id=$1', [u.id]); res.json({ ok: true }); }));
  app.post('/api/chat', rateLimit(30), authed(async (req, res, user) => {
    const text = z.string().min(1).max(1000).parse(req.body.message);
    if (!llm) return res.status(503).json({ error: 'No LLM is configured on this server' });
    if (busy.has(user.id)) return res.status(409).json({ error: 'Still working on your last message' });
    busy.add(user.id);
    const send = sse(res);
    let mcp;
    try {
      const session = sessions.get(user.id) ?? newSession();
      sessions.set(user.id, session);
      mcp = await connectMcp(`http://127.0.0.1:${req.socket.localPort}/mcp`, tokenOf(req)!);
      const orderNotes = (await commerce.orders(user, 5)).map(o => `${o.restaurant_name}: ${o.items.map((i: any) => i.name).join(', ')}`);
      await runTurn({ llm, mcp, user, session, text, orderNotes, emit: send });
    } catch (e: any) {
      console.error(e);
      // A half-finished turn would leave the history unusable, so start a fresh conversation.
      sessions.delete(user.id);
      send({ type: 'error', text: 'Genie hit a problem and reset the chat. Your cart is safe.' });
    } finally {
      busy.delete(user.id);
      await mcp?.close();
      send({ type: 'done' });
      res.end();
    }
  }));

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) return void res.status(400).json({ error: err.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
    if (err instanceof CommerceError) return void res.status(err.code === 'not_found' ? 404 : err.code === 'bad_login' ? 401 : 409).json({ error: err.message, code: err.code });
    console.error(err);
    if (!res.headersSent) res.status(500).json({ error: 'Internal error' });
  });
  return app;
}
