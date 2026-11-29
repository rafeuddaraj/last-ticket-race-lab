import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, POOL_MAX, DATABASE_URL, resetShop, shopState, lockWaits } from './db.js';
import { strategies, labels } from './strategies.js';

const PORT = Number(process.env.PORT ?? 3000);
const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const MAX_BUYERS = POOL_MAX - 5;

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
};

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}

const clamp = (value, min, max, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
};

/**
 * Reset the shop, release every buyer at the same moment, and record
 * what each one saw plus how many sessions were waiting on locks.
 */
async function runRace(body) {
  const name = strategies[body.strategy] ? body.strategy : 'naive';
  const stock = clamp(body.stock, 1, 1000, 10);
  const buyers = clamp(body.buyers, 1, MAX_BUYERS, 100);
  const thinkMs = clamp(body.thinkMs, 0, 500, 0);
  const check = Boolean(body.check);

  await resetShop({ stock, check });

  const t0 = performance.now();
  const lockSamples = [];
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const waits = await lockWaits().catch(() => []);
      lockSamples.push({ t: Math.round(performance.now() - t0), waiting: waits.length });
      await new Promise((r) => setTimeout(r, 15));
    }
  })();

  const timeline = await Promise.all(
    Array.from({ length: buyers }, async (_, i) => {
      const start = performance.now() - t0;
      let outcome;
      try {
        const r = await strategies[name](i + 1, { thinkMs });
        outcome = { result: r.ok ? 'sold' : 'refused', attempts: r.attempts, reason: r.reason ?? null };
      } catch (error) {
        outcome = { result: 'error', attempts: 1, reason: error.code === '23514' ? 'CHECK (stock >= 0) rejected the write' : error.message };
      }
      return { buyer: i + 1, start: Math.round(start * 10) / 10, end: Math.round((performance.now() - t0) * 10) / 10, ...outcome };
    }),
  );

  const durationMs = Math.round(performance.now() - t0);
  sampling = false;
  await sampler;

  const state = await shopState();
  const sold = timeline.filter((b) => b.result === 'sold').length;
  return {
    strategy: name,
    label: labels[name],
    settings: { stock, buyers, thinkMs, check },
    ticketsForSale: stock,
    ordersCreated: state.orders,
    stockLeft: state.stockLeft,
    oversold: Math.max(0, state.orders - stock),
    toldSold: sold,
    refused: timeline.filter((b) => b.result === 'refused').length,
    errors: timeline.filter((b) => b.result === 'error').length,
    retries: timeline.reduce((sum, b) => sum + (b.attempts - 1), 0),
    maxWaiting: lockSamples.reduce((m, s) => Math.max(m, s.waiting), 0),
    durationMs,
    timeline,
    lockSamples,
  };
}

let nextBuyer = 1;

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (req.method === 'POST' && url.pathname === '/api/race') return json(res, 200, await runRace(await readJson(req)));

    if (req.method === 'POST' && url.pathname === '/api/reset') {
      const body = await readJson(req);
      await resetShop({ stock: clamp(body.stock, 1, 1000, 10), check: Boolean(body.check) });
      nextBuyer = 1;
      return json(res, 200, await shopState());
    }

    // One real HTTP request = one buyer. Used by scripts/bench.js.
    if (req.method === 'POST' && url.pathname === '/api/buy') {
      const name = url.searchParams.get('strategy') ?? 'naive';
      if (!strategies[name]) return json(res, 400, { error: `unknown strategy "${name}"` });
      const r = await strategies[name](nextBuyer++, { thinkMs: clamp(url.searchParams.get('thinkMs'), 0, 500, 0) });
      return json(res, r.ok ? 200 : 409, r);
    }

    if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, await shopState());
    if (req.method === 'GET' && url.pathname === '/api/locks') return json(res, 200, await lockWaits());
    if (req.method === 'GET' && url.pathname === '/api/strategies') return json(res, 200, { labels, maxBuyers: MAX_BUYERS });

    if (req.method === 'GET') {
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (!TYPES[extname(file)] || file.includes('..')) return json(res, 404, { error: 'not found' });
      const body = await readFile(join(PUBLIC_DIR, file));
      res.writeHead(200, { 'content-type': TYPES[extname(file)] });
      return res.end(body);
    }
    json(res, 404, { error: 'not found' });
  } catch (error) {
    if (error.code === 'ENOENT') return json(res, 404, { error: 'not found' });
    json(res, 500, { error: error.message });
  }
});

server.listen(PORT, () => {
  console.log(`Last Ticket Race Lab running at http://localhost:${PORT}`);
  console.log(`Database: ${new URL(DATABASE_URL).host}, pool size ${POOL_MAX}`);
});

const shutdown = () => server.close(() => pool.end().then(() => process.exit(0)));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
