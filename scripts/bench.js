// Real HTTP: for every strategy, reset the shop and send all buyers to
// POST /api/buy at once, one request per buyer. Start the server first.
const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const STOCK = Number(process.env.STOCK ?? 10);
const BUYERS = Number(process.env.BUYERS ?? 100);
const STRATEGIES = (process.env.STRATEGIES ?? 'naive,decrement,atomic,forUpdate,optimistic,serializable').split(',');

const post = (path, body) =>
  fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });

console.log(`${BUYERS} concurrent HTTP requests per strategy, ${STOCK} tickets for sale, against ${BASE}\n`);
console.log('strategy       200 sold  409 refused  other  orders  stock left  oversold   time');
console.log('-------------  --------  -----------  -----  ------  ----------  --------  -----');

for (const strategy of STRATEGIES) {
  await post('/api/reset', { stock: STOCK });
  const t0 = performance.now();
  const statuses = await Promise.all(
    Array.from({ length: BUYERS }, () => post(`/api/buy?strategy=${strategy}`).then(async (r) => { await r.arrayBuffer(); return r.status; })),
  );
  const ms = Math.round(performance.now() - t0);
  const state = await (await fetch(`${BASE}/api/state`)).json();
  const count = (s) => statuses.filter((x) => x === s).length;
  const other = statuses.length - count(200) - count(409);
  console.log(
    `${strategy.padEnd(13)}  ${String(count(200)).padStart(8)}  ${String(count(409)).padStart(11)}  ${String(other).padStart(5)}  ` +
      `${String(state.orders).padStart(6)}  ${String(state.stockLeft).padStart(10)}  ${String(Math.max(0, state.orders - STOCK)).padStart(8)}  ${String(ms).padStart(3)} ms`,
  );
}
