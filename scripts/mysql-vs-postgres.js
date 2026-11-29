// The same two-buyer race, run step by step on PostgreSQL and on MySQL (InnoDB),
// at the isolation level each database calls REPEATABLE READ, plus each default.
// Needs both databases: docker compose --profile mysql up -d
import pg from 'pg';
import mysql from 'mysql2/promise';
import { DATABASE_URL } from '../src/db.js';

const MYSQL_URL = process.env.MYSQL_URL ?? 'mysql://lab:lab@localhost:53306/lab';

function postgresDriver() {
  return {
    name: 'PostgreSQL',
    connect: async () => {
      const c = new pg.Client({ connectionString: DATABASE_URL });
      await c.connect();
      return { q: async (sql, p) => (await c.query(sql, p)).rows, end: () => c.end() };
    },
    version: async (db) => (await db.q('SHOW server_version'))[0].server_version,
    begin: (level) => `BEGIN ISOLATION LEVEL ${level}`,
    beginParts: () => [],
  };
}

function mysqlDriver() {
  return {
    name: 'MySQL',
    connect: async () => {
      const c = await mysql.createConnection(MYSQL_URL);
      return { q: async (sql, p) => (await c.query(sql, p))[0], end: () => c.end() };
    },
    version: async (db) => (await db.q('SELECT VERSION() AS v'))[0].v,
    begin: () => 'START TRANSACTION',
    beginParts: (level) => [`SET TRANSACTION ISOLATION LEVEL ${level}`],
  };
}

async function race(driver, level) {
  const admin = await driver.connect();
  await admin.q('DROP TABLE IF EXISTS isolation_demo');
  await admin.q('CREATE TABLE isolation_demo (id int PRIMARY KEY, stock int NOT NULL)');
  await admin.q('INSERT INTO isolation_demo (id, stock) VALUES (1, 1)');
  const A = await driver.connect();
  const B = await driver.connect();
  const lines = [];
  let outcome;
  try {
    for (const s of driver.beginParts(level)) { await A.q(s); await B.q(s); }
    await A.q(driver.begin(level));
    const a = (await A.q('SELECT stock FROM isolation_demo WHERE id = 1'))[0].stock; lines.push(`A  SELECT stock -> ${a}`);
    await B.q(driver.begin(level));
    const b = (await B.q('SELECT stock FROM isolation_demo WHERE id = 1'))[0].stock; lines.push(`B  SELECT stock -> ${b}`);
    await A.q(`UPDATE isolation_demo SET stock = ${a - 1} WHERE id = 1`); await A.q('COMMIT'); lines.push(`A  UPDATE stock = ${a - 1}, COMMIT`);
    try {
      await B.q(`UPDATE isolation_demo SET stock = ${b - 1} WHERE id = 1`); await B.q('COMMIT');
      lines.push(`B  UPDATE stock = ${b - 1}, COMMIT  -> accepted`);
      outcome = 'LOST UPDATE: both buyers were sold the last ticket';
    } catch (error) {
      lines.push(`B  UPDATE -> ERROR ${error.code}: ${error.message}`);
      outcome = 'prevented: the database refused the second write (retry it)';
      await B.q('ROLLBACK').catch(() => {});
    }
    const v = await driver.version(admin);
    console.log(`${driver.name} ${v}, ${level}`);
    for (const l of lines) console.log(`  ${l}`);
    console.log(`  => ${outcome}\n`);
  } finally {
    await Promise.all([admin.end(), A.end(), B.end()]);
  }
}

await race(postgresDriver(), 'READ COMMITTED');
await race(postgresDriver(), 'REPEATABLE READ');
await race(mysqlDriver(), 'READ COMMITTED');
await race(mysqlDriver(), 'REPEATABLE READ');
