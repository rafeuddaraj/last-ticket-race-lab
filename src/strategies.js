import { pool } from './db.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Every strategy sells one ticket to one buyer and returns
 * { ok, attempts, reason }.
 *
 * `thinkMs` simulates the work a real checkout does between reading the
 * stock and writing the order (validating a coupon, calling a payment API).
 * It does not create the race; it only makes the window wider and easier to see.
 */

async function inTransaction(begin, work) {
  const client = await pool.connect();
  try {
    await client.query(begin);
    const result = await work(client);
    await client.query(result.ok ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** 1. Read the stock, check it in application code, write the new number. */
export async function naive(buyer, { thinkMs = 0 } = {}) {
  return inTransaction('BEGIN', async (db) => {
    const { rows: [t] } = await db.query('SELECT stock FROM tickets WHERE id = 1');
    if (t.stock < 1) return { ok: false, attempts: 1, reason: 'sold out' };
    if (thinkMs) await sleep(thinkMs);
    await db.query('UPDATE tickets SET stock = $1 WHERE id = 1', [t.stock - 1]);
    await db.query('INSERT INTO orders (ticket_id, buyer) VALUES (1, $1)', [buyer]);
    return { ok: true, attempts: 1 };
  });
}

/** 2. Same check, but decrement relative to the current value. */
export async function decrement(buyer, { thinkMs = 0 } = {}) {
  return inTransaction('BEGIN', async (db) => {
    const { rows: [t] } = await db.query('SELECT stock FROM tickets WHERE id = 1');
    if (t.stock < 1) return { ok: false, attempts: 1, reason: 'sold out' };
    if (thinkMs) await sleep(thinkMs);
    await db.query('UPDATE tickets SET stock = stock - 1 WHERE id = 1');
    await db.query('INSERT INTO orders (ticket_id, buyer) VALUES (1, $1)', [buyer]);
    return { ok: true, attempts: 1 };
  });
}

/** Fix 1. Put the check inside the write: one atomic, conditional UPDATE. */
export async function atomic(buyer, { thinkMs = 0 } = {}) {
  return inTransaction('BEGIN', async (db) => {
    if (thinkMs) await sleep(thinkMs);
    const res = await db.query('UPDATE tickets SET stock = stock - 1 WHERE id = 1 AND stock > 0');
    if (res.rowCount === 0) return { ok: false, attempts: 1, reason: 'sold out' };
    await db.query('INSERT INTO orders (ticket_id, buyer) VALUES (1, $1)', [buyer]);
    return { ok: true, attempts: 1 };
  });
}

/** Fix 2. Pessimistic: lock the row while you read it, so others queue. */
export async function forUpdate(buyer, { thinkMs = 0 } = {}) {
  return inTransaction('BEGIN', async (db) => {
    const { rows: [t] } = await db.query('SELECT stock FROM tickets WHERE id = 1 FOR UPDATE');
    if (t.stock < 1) return { ok: false, attempts: 1, reason: 'sold out' };
    if (thinkMs) await sleep(thinkMs);
    await db.query('UPDATE tickets SET stock = stock - 1 WHERE id = 1');
    await db.query('INSERT INTO orders (ticket_id, buyer) VALUES (1, $1)', [buyer]);
    return { ok: true, attempts: 1 };
  });
}

/** Fix 3. Optimistic: write only if nobody changed the row since you read it. */
export async function optimistic(buyer, { thinkMs = 0, maxAttempts = 100 } = {}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const result = await inTransaction('BEGIN', async (db) => {
      const { rows: [t] } = await db.query('SELECT stock, version FROM tickets WHERE id = 1');
      if (t.stock < 1) return { ok: false, final: true, reason: 'sold out' };
      if (thinkMs) await sleep(thinkMs);
      const res = await db.query(
        'UPDATE tickets SET stock = stock - 1, version = version + 1 WHERE id = 1 AND version = $1',
        [t.version],
      );
      if (res.rowCount === 0) return { ok: false, final: false, reason: 'version changed' };
      await db.query('INSERT INTO orders (ticket_id, buyer) VALUES (1, $1)', [buyer]);
      return { ok: true, final: true };
    });
    if (result.final) return { ok: result.ok, attempts: attempt, reason: result.reason };
  }
  return { ok: false, attempts: maxAttempts, reason: 'gave up' };
}

/** Fix 4. Let the database detect the conflict, and retry on SQLSTATE 40001. */
export async function serializable(buyer, { thinkMs = 0, maxAttempts = 100 } = {}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await inTransaction('BEGIN ISOLATION LEVEL SERIALIZABLE', async (db) => {
        const { rows: [t] } = await db.query('SELECT stock FROM tickets WHERE id = 1');
        if (t.stock < 1) return { ok: false, reason: 'sold out' };
        if (thinkMs) await sleep(thinkMs);
        await db.query('UPDATE tickets SET stock = $1 WHERE id = 1', [t.stock - 1]);
        await db.query('INSERT INTO orders (ticket_id, buyer) VALUES (1, $1)', [buyer]);
        return { ok: true };
      });
      return { ...result, attempts: attempt };
    } catch (error) {
      if (error.code !== '40001') throw error; // only serialization failures are safe to retry
      await sleep(Math.random() * Math.min(50, 2 ** attempt)); // jittered backoff
    }
  }
  return { ok: false, attempts: maxAttempts, reason: 'gave up' };
}

export const strategies = { naive, decrement, atomic, forUpdate, optimistic, serializable };

export const labels = {
  naive: 'Read, check, write (the bug)',
  decrement: 'Read, check, decrement (half a fix)',
  atomic: 'Fix 1: atomic conditional UPDATE',
  forUpdate: 'Fix 2: SELECT ... FOR UPDATE',
  optimistic: 'Fix 3: optimistic version check',
  serializable: 'Fix 4: SERIALIZABLE + retry',
};
