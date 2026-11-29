const $ = (id) => document.getElementById(id);
const SVG = 'http://www.w3.org/2000/svg';

const SQL = {
  naive: "SELECT stock FROM tickets WHERE id = 1;\n-- application: if (stock < 1) refuse\nUPDATE tickets SET stock = <stock - 1> WHERE id = 1;",
  decrement: "SELECT stock FROM tickets WHERE id = 1;\n-- application: if (stock < 1) refuse\nUPDATE tickets SET stock = stock - 1 WHERE id = 1;",
  atomic: "UPDATE tickets SET stock = stock - 1\nWHERE id = 1 AND stock > 0;   -- 0 rows updated means sold out",
  forUpdate: "SELECT stock FROM tickets WHERE id = 1 FOR UPDATE;   -- others wait here\nUPDATE tickets SET stock = stock - 1 WHERE id = 1;",
  optimistic: "SELECT stock, version FROM tickets WHERE id = 1;\nUPDATE tickets SET stock = stock - 1, version = version + 1\nWHERE id = 1 AND version = <version>;   -- 0 rows: retry",
  serializable: "BEGIN ISOLATION LEVEL SERIALIZABLE;\nSELECT stock FROM tickets WHERE id = 1;\nUPDATE tickets SET stock = <stock - 1> WHERE id = 1;\nCOMMIT;   -- SQLSTATE 40001: retry the whole transaction",
};

const COLORS = { sold: '#ffc83b', refused: '#5c5c5c', error: '#ff6b6b', retry: '#4fc3f7' };

function el(name, attrs = {}, parent) {
  const node = document.createElementNS(SVG, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (parent) parent.appendChild(node);
  return node;
}

function text(parent, x, y, content, attrs = {}) {
  const t = el('text', { x, y, fill: '#9a9a9a', 'font-size': 12, ...attrs }, parent);
  t.textContent = content;
  return t;
}

function settings() {
  return {
    strategy: $('strategy').value,
    stock: Number($('stock').value),
    buyers: Number($('buyers').value),
    thinkMs: Number($('thinkMs').value),
    check: $('check').checked,
  };
}

async function race(body) {
  const res = await fetch('/api/race', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error((await res.json()).error);
  return res.json();
}

function showStats(r) {
  $('sForSale').textContent = r.ticketsForSale;
  $('sOrders').textContent = r.ordersCreated;
  $('sStock').textContent = r.stockLeft;
  $('sOversold').textContent = r.oversold;
  $('oversoldCard').className = 'stat ' + (r.oversold > 0 ? 'bad' : 'good');
  const counterBroken = r.ordersCreated + r.stockLeft !== r.ticketsForSale;
  $('details').textContent =
    `${r.label}. ${r.toldSold} buyers were told "you got a ticket", ${r.refused} were told "sold out", ${r.errors} were rejected by the database, ` +
    `${r.retries} retries, at most ${r.maxWaiting} sessions waiting on a lock, ${r.durationMs} ms in total.` +
    (counterBroken ? ` Orders plus stock left should equal ${r.ticketsForSale}, but they add up to ${r.ordersCreated + r.stockLeft}.` : '');
}

function drawTimeline(r) {
  const svg = $('timeline');
  svg.replaceChildren();
  const rows = r.timeline.length;
  const rowH = rows > 120 ? 2 : 4;
  const gap = 1;
  const left = 46, top = 10, right = 12;
  const width = 1000;
  const height = top + rows * (rowH + gap) + 34;
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  const maxT = Math.max(1, ...r.timeline.map((b) => b.end));
  const x = (t) => left + (t / maxT) * (width - left - right);

  for (let i = 0; i <= 4; i++) {
    const t = (maxT / 4) * i;
    el('line', { x1: x(t), x2: x(t), y1: top, y2: height - 26, stroke: '#2c2c2c' }, svg);
    text(svg, x(t), height - 10, `${Math.round(t)} ms`, { 'text-anchor': i === 0 ? 'start' : i === 4 ? 'end' : 'middle' });
  }
  text(svg, 0, top + 10, 'buyer 1');
  text(svg, 0, top + rows * (rowH + gap), `buyer ${rows}`);

  r.timeline.forEach((b, i) => {
    const kind = b.result === 'sold' && b.attempts > 1 ? 'retry' : b.result;
    const rect = el('rect', {
      x: x(b.start), y: top + i * (rowH + gap), width: Math.max(1.5, x(b.end) - x(b.start)), height: rowH, rx: 1, fill: COLORS[kind],
    }, svg);
    const title = el('title', {}, rect);
    title.textContent = `buyer ${b.buyer}: ${b.result}${b.reason ? ` (${b.reason})` : ''}, ${b.start} to ${b.end} ms, ${b.attempts} attempt(s)`;
  });
}

function drawLocks(r) {
  const svg = $('locks');
  svg.replaceChildren();
  const width = 1000, height = 160, left = 46, right = 12, top = 12, bottom = 28;
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  const samples = r.lockSamples.length ? r.lockSamples : [{ t: 0, waiting: 0 }];
  const maxT = Math.max(1, r.durationMs, ...samples.map((s) => s.t));
  const maxW = Math.max(1, ...samples.map((s) => s.waiting));
  const x = (t) => left + (t / maxT) * (width - left - right);
  const y = (w) => top + (1 - w / maxW) * (height - top - bottom);

  el('line', { x1: left, x2: width - right, y1: y(0), y2: y(0), stroke: '#2c2c2c' }, svg);
  text(svg, 0, y(maxW) + 4, String(maxW));
  text(svg, 0, y(0) + 4, '0');
  text(svg, left, height - 8, '0 ms');
  text(svg, width - right, height - 8, `${maxT} ms`, { 'text-anchor': 'end' });

  let d = `M ${x(samples[0].t)} ${y(samples[0].waiting)}`;
  for (const s of samples.slice(1)) d += ` H ${x(s.t)} V ${y(s.waiting)}`;
  el('path', { d, fill: 'none', stroke: '#ffc83b', 'stroke-width': 2 }, svg);
  if (r.maxWaiting === 0) text(svg, width / 2, height / 2, 'No session ever waited on a lock in this run', { 'text-anchor': 'middle', 'font-size': 14 });
}

function addCompareRow(r) {
  const tr = document.createElement('tr');
  const cells = [r.label, r.ticketsForSale, r.ordersCreated, r.stockLeft, r.oversold, r.retries, r.maxWaiting, `${r.durationMs} ms`];
  cells.forEach((value, i) => {
    const td = document.createElement('td');
    td.textContent = value;
    if (i === 4 && r.oversold > 0) td.className = 'bad';
    tr.appendChild(td);
  });
  $('compareTable').querySelector('tbody').appendChild(tr);
}

async function withButtons(fn) {
  $('run').disabled = $('compare').disabled = true;
  try { await fn(); } catch (e) { $('details').textContent = `Error: ${e.message}`; }
  finally { $('run').disabled = $('compare').disabled = false; }
}

$('run').addEventListener('click', () => withButtons(async () => {
  const r = await race(settings());
  showStats(r); drawTimeline(r); drawLocks(r);
}));

$('compare').addEventListener('click', () => withButtons(async () => {
  $('compareTable').querySelector('tbody').replaceChildren();
  const base = settings();
  for (const strategy of Object.keys(SQL)) {
    $('strategy').value = strategy;
    $('sql').textContent = SQL[strategy];
    const r = await race({ ...base, strategy });
    addCompareRow(r);
    showStats(r); drawTimeline(r); drawLocks(r);
  }
}));

$('thinkMs').addEventListener('input', () => { $('thinkOut').textContent = `${$('thinkMs').value} ms`; });
$('strategy').addEventListener('change', () => { $('sql').textContent = SQL[$('strategy').value]; });

const { labels, maxBuyers } = await (await fetch('/api/strategies')).json();
for (const [value, label] of Object.entries(labels)) {
  const option = document.createElement('option');
  option.value = value; option.textContent = label;
  $('strategy').appendChild(option);
}
$('buyers').max = maxBuyers;

// Shareable runs: /?strategy=naive&stock=10&buyers=100&think=0&check=1&run=1 (or &compare=1)
const params = new URLSearchParams(location.search);
if (params.has('strategy') && labels[params.get('strategy')]) $('strategy').value = params.get('strategy');
if (params.has('stock')) $('stock').value = params.get('stock');
if (params.has('buyers')) $('buyers').value = params.get('buyers');
if (params.has('think')) { $('thinkMs').value = params.get('think'); $('thinkOut').textContent = `${$('thinkMs').value} ms`; }
if (params.get('check') === '1') $('check').checked = true;
$('sql').textContent = SQL[$('strategy').value];
if (params.get('run') === '1') $('run').click();
else if (params.get('compare') === '1') $('compare').click();
