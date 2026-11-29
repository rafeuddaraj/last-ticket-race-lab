import pg from 'pg';

export const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://lab:lab@localhost:55432/lab';

// The pool must be at least as large as the number of buyers you race.
// With the node-postgres default of 10 connections, 100 "simultaneous" buyers
// would really run 10 at a time, and the race would mostly hide.
export const POOL_MAX = Number(process.env.POOL_MAX ?? 120);

export const pool = new pg.Pool({ connectionString: DATABASE_URL, max: POOL_MAX });

/**
 * Recreate the two tables with a fresh stock of tickets.
 * `check` adds CHECK (stock >= 0), the database-level safety net.
 */
export async function resetShop({ stock, check = false }) {
  await pool.query('DROP TABLE IF EXISTS orders');
  await pool.query('DROP TABLE IF EXISTS tickets');
  await pool.query(`
    CREATE TABLE tickets (
      id       int PRIMARY KEY,
      name     text NOT NULL,
      stock    int  NOT NULL ${check ? 'CHECK (stock >= 0)' : ''},
      version  int  NOT NULL DEFAULT 0
    )`);
  await pool.query(`
    CREATE TABLE orders (
      id         bigserial PRIMARY KEY,
      ticket_id  int NOT NULL REFERENCES tickets (id),
      buyer      int NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )`);
  await pool.query(`INSERT INTO tickets (id, name, stock) VALUES (1, 'Concert, front row', $1)`, [stock]);
}

export async function shopState() {
  const { rows: [t] } = await pool.query('SELECT stock, version FROM tickets WHERE id = 1');
  const { rows: [o] } = await pool.query('SELECT count(*)::int AS orders FROM orders');
  return { stockLeft: t.stock, version: t.version, orders: o.orders };
}

/** Sessions in this database that are waiting on a lock, and who blocks them. */
export async function lockWaits() {
  const { rows } = await pool.query(`
    SELECT a.pid,
           pg_blocking_pids(a.pid) AS blocked_by,
           a.wait_event_type,
           a.wait_event,
           left(a.query, 80) AS query
    FROM pg_stat_activity a
    WHERE a.datname = current_database()
      AND a.pid <> pg_backend_pid()
      AND cardinality(pg_blocking_pids(a.pid)) > 0
    ORDER BY a.pid`);
  return rows;
}
