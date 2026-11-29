// Two buyers, A and B, one ticket. Each scenario runs the same steps in a
// fixed order, so the race happens every time and you can read it line by line.
import pg from 'pg';
import { DATABASE_URL } from '../src/db.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = { v: 0 };
const log = (who, what) => console.log(`  ${String(Math.round(performance.now() - t0.v)).padStart(5)} ms  ${who}  ${what}`);

async function freshShop(admin) {
  await admin.query('DROP TABLE IF EXISTS orders; DROP TABLE IF EXISTS tickets;');
  await admin.query('CREATE TABLE tickets (id int PRIMARY KEY, stock int NOT NULL, version int NOT NULL DEFAULT 0)');
  await admin.query('CREATE TABLE orders (id bigserial PRIMARY KEY, ticket_id int NOT NULL, buyer text NOT NULL)');
  await admin.query('INSERT INTO tickets (id, stock) VALUES (1, 1)');
}

async function result(admin) {
  const { rows: [t] } = await admin.query('SELECT stock FROM tickets WHERE id = 1');
  const { rows: [o] } = await admin.query('SELECT count(*)::int AS n FROM orders');
  console.log(`  Result: ${o.n} order(s) for 1 ticket, stock column shows ${t.stock}\n`);
}

async function scenario(title, steps) {
  const admin = new pg.Client({ connectionString: DATABASE_URL });
  const A = new pg.Client({ connectionString: DATABASE_URL });
  const B = new pg.Client({ connectionString: DATABASE_URL });
  await Promise.all([admin.connect(), A.connect(), B.connect()]);
  await freshShop(admin);
  console.log(`${title}\n  (stock starts at 1)`);
  t0.v = performance.now();
  try {
    await steps(A, B);
  } finally {
    await result(admin);
    await Promise.all([admin.end(), A.end(), B.end()]);
  }
}

await scenario('1. Read, check, write  (READ COMMITTED, the PostgreSQL default)', async (A, B) => {
  await A.query('BEGIN'); const a = (await A.query('SELECT stock FROM tickets WHERE id = 1')).rows[0].stock; log('A', `SELECT stock            -> ${a}`);
  await B.query('BEGIN'); const b = (await B.query('SELECT stock FROM tickets WHERE id = 1')).rows[0].stock; log('B', `SELECT stock            -> ${b}`);
  await A.query('UPDATE tickets SET stock = $1 WHERE id = 1', [a - 1]); await A.query("INSERT INTO orders (ticket_id, buyer) VALUES (1, 'A')");
  await A.query('COMMIT'); log('A', `UPDATE stock = ${a - 1}, INSERT order, COMMIT`);
  await B.query('UPDATE tickets SET stock = $1 WHERE id = 1', [b - 1]); await B.query("INSERT INTO orders (ticket_id, buyer) VALUES (1, 'B')");
  await B.query('COMMIT'); log('B', `UPDATE stock = ${b - 1}, INSERT order, COMMIT`);
});

await scenario('2. Read, check, decrement', async (A, B) => {
  await A.query('BEGIN'); log('A', `SELECT stock            -> ${(await A.query('SELECT stock FROM tickets WHERE id = 1')).rows[0].stock}`);
  await B.query('BEGIN'); log('B', `SELECT stock            -> ${(await B.query('SELECT stock FROM tickets WHERE id = 1')).rows[0].stock}`);
  await A.query('UPDATE tickets SET stock = stock - 1 WHERE id = 1'); await A.query("INSERT INTO orders (ticket_id, buyer) VALUES (1, 'A')");
  await A.query('COMMIT'); log('A', 'UPDATE stock = stock - 1, INSERT order, COMMIT');
  await B.query('UPDATE tickets SET stock = stock - 1 WHERE id = 1'); await B.query("INSERT INTO orders (ticket_id, buyer) VALUES (1, 'B')");
  await B.query('COMMIT'); log('B', 'UPDATE stock = stock - 1, INSERT order, COMMIT');
});

await scenario('3. Fix 1: atomic conditional UPDATE', async (A, B) => {
  await A.query('BEGIN'); const ra = await A.query('UPDATE tickets SET stock = stock - 1 WHERE id = 1 AND stock > 0');
  log('A', `UPDATE ... WHERE stock > 0  -> ${ra.rowCount} row updated (not committed yet)`);
  await B.query('BEGIN'); log('B', 'UPDATE ... WHERE stock > 0  (blocks: A holds the row)');
  const pending = B.query('UPDATE tickets SET stock = stock - 1 WHERE id = 1 AND stock > 0');
  await sleep(500);
  await A.query("INSERT INTO orders (ticket_id, buyer) VALUES (1, 'A')"); await A.query('COMMIT'); log('A', 'INSERT order, COMMIT');
  const rb = await pending; log('B', `...re-checks stock > 0 on the new row -> ${rb.rowCount} rows updated, sold out`);
  await B.query('ROLLBACK');
});

await scenario('4. Fix 2: SELECT ... FOR UPDATE', async (A, B) => {
  await A.query('BEGIN'); log('A', `SELECT ... FOR UPDATE   -> ${(await A.query('SELECT stock FROM tickets WHERE id = 1 FOR UPDATE')).rows[0].stock} (row locked)`);
  await B.query('BEGIN'); log('B', 'SELECT ... FOR UPDATE   (blocks: waits for A)');
  const pending = B.query('SELECT stock FROM tickets WHERE id = 1 FOR UPDATE');
  await sleep(500);
  await A.query('UPDATE tickets SET stock = stock - 1 WHERE id = 1'); await A.query("INSERT INTO orders (ticket_id, buyer) VALUES (1, 'A')");
  await A.query('COMMIT'); log('A', 'UPDATE stock = stock - 1, INSERT order, COMMIT (lock released)');
  const sb = (await pending).rows[0].stock; log('B', `...gets the lock        -> ${sb}, sold out`);
  await B.query('ROLLBACK');
});

await scenario('5. Fix 3: optimistic version check', async (A, B) => {
  const ra = (await A.query('SELECT stock, version FROM tickets WHERE id = 1')).rows[0]; log('A', `SELECT stock, version   -> ${ra.stock}, v${ra.version}`);
  const rb = (await B.query('SELECT stock, version FROM tickets WHERE id = 1')).rows[0]; log('B', `SELECT stock, version   -> ${rb.stock}, v${rb.version}`);
  await A.query('BEGIN');
  const ua = await A.query('UPDATE tickets SET stock = stock - 1, version = version + 1 WHERE id = 1 AND version = $1', [ra.version]);
  await A.query("INSERT INTO orders (ticket_id, buyer) VALUES (1, 'A')"); await A.query('COMMIT');
  log('A', `UPDATE ... WHERE version = ${ra.version} -> ${ua.rowCount} row, INSERT order, COMMIT`);
  const ub = await B.query('UPDATE tickets SET stock = stock - 1, version = version + 1 WHERE id = 1 AND version = $1', [rb.version]);
  log('B', `UPDATE ... WHERE version = ${rb.version} -> ${ub.rowCount} rows, someone got there first, retry`);
  const again = (await B.query('SELECT stock, version FROM tickets WHERE id = 1')).rows[0]; log('B', `SELECT stock, version   -> ${again.stock}, v${again.version}, sold out`);
});

await scenario('6. Fix 4: SERIALIZABLE with retry', async (A, B) => {
  await A.query('BEGIN ISOLATION LEVEL SERIALIZABLE'); const a = (await A.query('SELECT stock FROM tickets WHERE id = 1')).rows[0].stock; log('A', `SELECT stock            -> ${a}`);
  await B.query('BEGIN ISOLATION LEVEL SERIALIZABLE'); const b = (await B.query('SELECT stock FROM tickets WHERE id = 1')).rows[0].stock; log('B', `SELECT stock            -> ${b}`);
  await A.query('UPDATE tickets SET stock = $1 WHERE id = 1', [a - 1]); await A.query("INSERT INTO orders (ticket_id, buyer) VALUES (1, 'A')");
  await A.query('COMMIT'); log('A', `UPDATE stock = ${a - 1}, INSERT order, COMMIT`);
  try {
    await B.query('UPDATE tickets SET stock = $1 WHERE id = 1', [b - 1]);
    log('B', 'UPDATE succeeded (unexpected)');
  } catch (error) {
    log('B', `UPDATE -> ERROR ${error.code}: ${error.message}`);
    await B.query('ROLLBACK');
    await B.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    log('B', `retry: SELECT stock      -> ${(await B.query('SELECT stock FROM tickets WHERE id = 1')).rows[0].stock}, sold out`);
    await B.query('ROLLBACK');
  }
});
