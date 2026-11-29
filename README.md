# Last Ticket Race Lab

Release a crowd of buyers at the same instant against a real PostgreSQL database and watch what happens to the last tickets. With the common "read the stock, check it, write the new value" code, 100 buyers fighting over 10 tickets all get a confirmation, and the database still says tickets are left. Then switch to one of four fixes and run the same crowd again.

![Last Ticket Race Lab: 10 tickets, 100 buyers, 100 orders created, 9 tickets still showing in stock](docs/ui-naive.png)

This lab accompanies the article [The Last Ticket Sold Twice: Race Conditions in Your Database, Proven and Fixed](https://www.rafeuddaraj.me/blog/race-conditions-last-ticket-sold-twice).

## What you can see

- **The bug happening**, with real numbers: orders created, stock left, and how many tickets were oversold.
- **Every buyer on one timeline**: when each request started, when the database answered, and whether it got a ticket, was told "sold out", was rejected by the database, or needed retries.
- **Lock waits live**: how many database sessions were waiting on a lock during the race, sampled from `pg_stat_activity` and `pg_blocking_pids()`.
- **Six strategies side by side** against the same crowd: two buggy ones and four fixes.
- **A step-by-step replay** of two buyers, A and B, so the race happens in the same order every time and you can read it line by line.
- **PostgreSQL versus MySQL**: the same race at each database's REPEATABLE READ, with different results.

## Quick start

You need Docker with Compose.

```bash
git clone https://github.com/rafeuddaraj/last-ticket-race-lab.git
cd last-ticket-race-lab
docker compose up -d --build
```

Open <http://localhost:3000>, pick a strategy, and press **Release the buyers**. Press **Compare every strategy** to run all six against the same crowd.

Stop everything with `docker compose down`.

### Without Docker

Use any PostgreSQL 13 or newer and Node.js 20 or newer:

```bash
npm install
DATABASE_URL=postgres://user:password@localhost:5432/yourdb npm start
```

Make sure the server allows enough connections. The lab opens up to 120 (set `POOL_MAX` to change it), so `max_connections` should be at least 150.

## The six strategies

Every strategy sells one ticket to one buyer, inside a transaction. They differ only in how they check and update the stock. The full code is in [`src/strategies.js`](src/strategies.js).

| Strategy | SQL, in short | Result |
| --- | --- | --- |
| Read, check, write (the bug) | `SELECT stock`, check in code, `UPDATE ... SET stock = <stock - 1>` | Oversells, and the stock count is wrong too (lost updates) |
| Read, check, decrement (half a fix) | `SELECT stock`, check in code, `UPDATE ... SET stock = stock - 1` | Oversells; stock goes negative |
| Fix 1: atomic conditional UPDATE | `UPDATE ... SET stock = stock - 1 WHERE id = 1 AND stock > 0` | Correct; check the affected row count |
| Fix 2: `SELECT ... FOR UPDATE` | Lock the row while reading, then update | Correct; other buyers queue behind the lock |
| Fix 3: optimistic version check | `UPDATE ... WHERE id = 1 AND version = <version read>`, retry on 0 rows | Correct; conflicts become retries |
| Fix 4: `SERIALIZABLE` + retry | Same code as the bug, at `SERIALIZABLE`, retry on SQLSTATE `40001` | Correct; the database refuses conflicting commits |

The **Add `CHECK (stock >= 0)`** option adds a database constraint. It turns the "decrement" bug into rejected writes instead of negative stock, but it cannot see the lost updates of the first strategy, because that code never writes a negative number.

The **think time** slider waits between reading and writing, like a real checkout that validates a coupon or calls a payment API. It does not create the race; it only widens the window.

## Real results

All numbers below come from running this repository with Docker on an Apple M1, PostgreSQL 18.7 and MySQL 8.4.13. Your timings will differ; the oversold counts are the point.

### 100 concurrent HTTP requests, 10 tickets

`npm run bench` sends one real HTTP request per buyer to `POST /api/buy`, all at once, for each strategy:

```console
$ npm run bench
100 concurrent HTTP requests per strategy, 10 tickets for sale, against http://localhost:3000

strategy       200 sold  409 refused  other  orders  stock left  oversold   time
-------------  --------  -----------  -----  ------  ----------  --------  -----
naive               100            0      0     100           6        90  432 ms
decrement           100            0      0     100         -90        90  178 ms
atomic               10           90      0      10           0         0   85 ms
forUpdate            10           90      0      10           0         0   76 ms
optimistic           10           90      0      10           0         0  116 ms
serializable         10           90      0      10           0         0  148 ms
```

### Two buyers, step by step

`npm run step` runs each strategy with two buyers, A and B, and one ticket, in a fixed order:

```console
$ npm run step
1. Read, check, write  (READ COMMITTED, the PostgreSQL default)
  (stock starts at 1)
      3 ms  A  SELECT stock            -> 1
      5 ms  B  SELECT stock            -> 1
      8 ms  A  UPDATE stock = 0, INSERT order, COMMIT
     10 ms  B  UPDATE stock = 0, INSERT order, COMMIT
  Result: 2 order(s) for 1 ticket, stock column shows 0

4. Fix 2: SELECT ... FOR UPDATE
  (stock starts at 1)
      2 ms  A  SELECT ... FOR UPDATE   -> 1 (row locked)
      2 ms  B  SELECT ... FOR UPDATE   (blocks: waits for A)
    506 ms  A  UPDATE stock = stock - 1, INSERT order, COMMIT (lock released)
    506 ms  B  ...gets the lock        -> 0, sold out
  Result: 1 order(s) for 1 ticket, stock column shows 0

6. Fix 4: SERIALIZABLE with retry
  (stock starts at 1)
      2 ms  A  SELECT stock            -> 1
      4 ms  B  SELECT stock            -> 1
      6 ms  A  UPDATE stock = 0, INSERT order, COMMIT
      7 ms  B  UPDATE -> ERROR 40001: could not serialize access due to concurrent update
      9 ms  B  retry: SELECT stock      -> 0, sold out
  Result: 1 order(s) for 1 ticket, stock column shows 0
```

The full output has all six scenarios.

### PostgreSQL versus MySQL

Both databases have an isolation level called REPEATABLE READ. They do not behave the same way. Start MySQL too, then run the comparison:

```bash
docker compose --profile mysql up -d
npm install
npm run mysql
```

```console
PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5), REPEATABLE READ
  A  SELECT stock -> 1
  B  SELECT stock -> 1
  A  UPDATE stock = 0, COMMIT
  B  UPDATE -> ERROR 40001: could not serialize access due to concurrent update
  => prevented: the database refused the second write (retry it)

MySQL 8.4.13, REPEATABLE READ
  A  SELECT stock -> 1
  B  SELECT stock -> 1
  A  UPDATE stock = 0, COMMIT
  B  UPDATE stock = 0, COMMIT  -> accepted
  => LOST UPDATE: both buyers were sold the last ticket
```

REPEATABLE READ is the default in MySQL (InnoDB). This matches what Martin Kleppmann's [Hermitage](https://github.com/ept/hermitage) tests report.

## Screenshots

`SELECT ... FOR UPDATE` with 20 ms of think time: exactly 10 orders, and up to 99 sessions queued behind the row lock.

![Fix 2: exactly 10 orders, and the lock chart shows sessions queued behind the row lock](docs/ui-forupdate.png)

The "decrement" bug with `CHECK (stock >= 0)`: the constraint rejects 90 writes, so no stock goes negative.

![The CHECK constraint rejects 90 writes](docs/ui-check.png)

Every strategy against the same crowd:

![All six strategies compared against 100 buyers and 10 tickets](docs/ui-compare.png)

## Shareable runs

The page reads its settings from the URL, so you can link straight to a run:

- <http://localhost:3000/?strategy=naive&stock=10&buyers=100&run=1>
- <http://localhost:3000/?strategy=forUpdate&stock=10&buyers=100&think=20&run=1>
- <http://localhost:3000/?strategy=decrement&stock=10&buyers=100&check=1&run=1>
- <http://localhost:3000/?stock=10&buyers=100&compare=1>

Parameters: `strategy` (`naive`, `decrement`, `atomic`, `forUpdate`, `optimistic`, `serializable`), `stock`, `buyers`, `think` (milliseconds), `check=1`, and `run=1` or `compare=1`.

## API

| Method and path | What it does |
| --- | --- |
| `POST /api/race` | Resets the shop and races `buyers` concurrent transactions. Body: `{ "strategy", "stock", "buyers", "thinkMs", "check" }`. Returns the counts, a per-buyer timeline and lock samples. |
| `POST /api/reset` | Resets the shop. Body: `{ "stock", "check" }`. |
| `POST /api/buy?strategy=atomic` | One buyer, one HTTP request. Returns `200` when a ticket was sold and `409` when it was refused. |
| `GET /api/state` | Current stock, version and order count. |
| `GET /api/locks` | Sessions currently waiting on a lock, and the sessions blocking them. |

## Notes on the setup

- **Pool size matters.** node-postgres opens at most 10 connections by default. With that pool, "100 simultaneous buyers" would really run 10 at a time and the race would mostly hide. The lab uses a pool of 120 (`POOL_MAX`).
- **The race does not need think time.** With the slider at 0 ms, the bug still oversells. The gap between the `SELECT` and the `UPDATE` is enough.
- **Retries have a cost.** In the comparison above, the optimistic and serializable strategies needed hundreds of retries to settle 100 buyers on 10 tickets. Under heavy contention on one row, the atomic update or a row lock is usually the cheaper fix.

## Project layout

```text
src/db.js                    connection pool, schema reset, lock monitoring query
src/strategies.js            the six strategies
src/server.js                HTTP server and API
public/                      the browser page (no framework)
scripts/bench.js             real HTTP load test
scripts/step.js              two-buyer step-by-step replay
scripts/mysql-vs-postgres.js REPEATABLE READ in both databases
docker-compose.yml           PostgreSQL 18, the app, and optional MySQL 8.4
```

## License

[MIT](LICENSE)
