// Watches the backpack.tf socket and scores each item in proxy_skus by expected ref profit per day.
const http = require("http");
const WebSocket = require("ws");
const { Pool } = require("pg");
const pricer = require("./pricing");
const kits = require("./kits");

const env = process.env;
const WS_URL = env.WS_URL || "wss://ws.backpack.tf/events";
const MIN = Number(env.MINUTE_MS) || 60000;          // lowered only for tests
const WAIT = 30 * MIN;                                // time a removed listing has to come back
const OWN = new Set((env.OWN_STEAMIDS || "76561199793316805,76561199784536114,76561199245800416,76561198781127521,76561198781776522").split(","));
const POPULAR_PER_DAY = 2, MIN_POPULAR = 0.33, MIN_OTHER = 1, READY_DAYS = 7;

const url = new URL(env.DATABASE_URL);
if (url.searchParams.get("sslmode") === "require") url.searchParams.set("uselibpqcompat", "true");
const pool = new Pool({ connectionString: url.toString(), max: 2 });
pool.on("error", (e) => console.error("error:", e.message));

let watched = new Set();
const live = new Map();     // listing id -> listing
const gone = new Map();     // listing id -> removed listing waiting to be judged
const bought = new Map();   // steamid|sku -> until when a new sell listing confirms a buy
const removals = new Map(); // steamid -> recent removal times
const offline = new Map();  // steamid -> ignore removals until
let fills = new Map();      // sku|side -> count not yet saved

const fill = (sku, side, n) => fills.set(sku + "\n" + side, (fills.get(sku + "\n" + side) || 0) + n);

// "I have 0 / 5", "Stock: 1/12", "I have 📦𝟏📦" -> how many the trader holds
function stockOf(details) {
  const m = String(details || "").normalize("NFKC").match(/(?:have|stock|📦)\D{0,6}(\d+)/i);
  return m ? Number(m[1]) : null;
}

// The socket only sends changes, so the existing book is loaded from the proxy's table.
// Snapshot rows have no listing id, so they get a made-up one: trader + item + side (+ copy).
const synth = (steamid, sku, side, item) => "fp|" + steamid + "|" + sku + "|" + side + "|" + (side === "sell" ? item : "");

async function seedLive() {
  const r = await pool.query(`SELECT sku, data->>'id' id, data->>'steamid' steamid, data->>'intent' side,
    data->>'price' ref, data->'item'->>'id' item, data->>'details' details
    FROM proxy_listings WHERE data->>'steamid' IS NOT NULL`);
  const now = Date.now(), inDb = new Set();
  for (const x of r.rows) {
    if (!watched.has(x.sku) || OWN.has(x.steamid) || (x.side !== "buy" && x.side !== "sell")) continue;
    const id = x.id || synth(x.steamid, x.sku, x.side, x.item || "");
    inDb.add(id);
    if (live.has(id) || gone.has(id)) continue;
    live.set(id, { id, sku: x.sku, steamid: x.steamid, side: x.side, ref: Number(x.ref) || 0, item: x.item || "", stock: stockOf(x.details), seen: now, counted: 0 });
  }
  // what the proxy no longer has is gone, unless it changed in the last 15 minutes (not saved yet)
  for (const [id, l] of live) if (!inDb.has(id) && now - l.seen > 15 * MIN && watched.has(l.sku)) live.delete(id);
}

function onUpdate(p) {
  const sku = p.item && p.item.name, steamid = String(p.steamid), ref = p.value && p.value.raw;
  if (!p.id || !watched.has(sku) || OWN.has(steamid)) return;
  const now = Date.now(), side = p.intent;
  const l = { id: p.id, sku, steamid, side, ref: Number(ref) || 0, item: String(p.item.id || ""), stock: stockOf(p.details), seen: now, counted: 0 };
  let old = live.get(p.id);
  const made = synth(steamid, sku, side, l.item);
  if (!old && live.has(made)) { old = live.get(made); live.delete(made); } // same listing, now with its real id
  // came back after being removed: same order (or same copy) is only a reprice
  for (const [id, g] of gone) {
    if (g.steamid !== steamid || g.sku !== sku || g.side !== side) continue;
    gone.delete(id);
    if (side === "sell" && g.item !== l.item) fill(sku, "sell", 1);
    else old = g;
    break;
  }
  if (old) {
    l.counted = old.counted;
    const moved = l.stock !== null && old.stock !== null && (side === "buy" ? l.stock > old.stock : l.stock < old.stock);
    if (moved) { fill(sku, side, 1); l.counted = now; }
  }
  const who = steamid + "|" + sku;
  if (side === "sell" && !old && bought.get(who) > now) { fill(sku, "buy", 0.5); bought.delete(who); }
  live.set(p.id, l);
}

function onDelete(p) {
  const steamid = String(p.steamid), now = Date.now();
  const times = (removals.get(steamid) || []).filter((t) => now - t < 2 * MIN);
  times.push(now);
  removals.set(steamid, times);
  if (times.length >= 5) offline.set(steamid, now + WAIT); // whole account went offline
  let id = p.id, l = live.get(id);
  if (!l && p.item) { // a snapshot listing: find it by trader and item
    id = synth(steamid, p.item.name, p.intent, String(p.item.id || ""));
    l = live.get(id);
  }
  if (!l) return;
  live.delete(id);
  gone.set(id, { ...l, at: now });
}

function judge() {
  const now = Date.now();
  for (const [id, g] of gone) {
    if (offline.get(g.steamid) > now) { gone.delete(id); continue; }
    if (now - g.at < WAIT) continue;
    gone.delete(id);
    if (now - g.counted < 2 * WAIT) continue; // already counted from its stock number
    fill(g.sku, g.side, 0.5);
    if (g.side === "buy") bought.set(g.steamid + "|" + g.sku, now + 360 * MIN);
  }
  for (const [k, t] of bought) if (t < now) bought.delete(k);
  for (const [k, t] of removals) if (now - t[t.length - 1] > 2 * MIN) removals.delete(k);
}

// median of the best three traders, so one bait listing cannot set the price
function bookPrice(list, best) {
  const per = new Map();
  for (const l of list) if (!per.has(l.steamid) || best(l.ref, per.get(l.steamid)) < 0) per.set(l.steamid, l.ref);
  const top = [...per.values()].sort(best).slice(0, 3);
  return { price: top[Math.floor(top.length / 2)], traders: per.size };
}

// Each side is sampled on its own, so an empty side keeps its recent average price.
async function samplePrices() {
  const books = new Map();
  for (const l of live.values()) {
    if (!(l.ref > 0) || (l.side !== "buy" && l.side !== "sell")) continue;
    const k = l.sku + "\n" + l.side;
    if (!books.has(k)) books.set(k, []);
    books.get(k).push(l);
  }
  const rows = [...books].map(([k, list]) => {
    const [sku, side] = k.split("\n");
    const b = bookPrice(list, side === "buy" ? (x, y) => y - x : (x, y) => x - y);
    return { sku, side, price: b.price, traders: b.traders };
  });
  await pool.query(
    `INSERT INTO scorer_prices SELECT sku, current_date, side, price, traders, 1
     FROM jsonb_to_recordset($1::jsonb) AS t(sku text, side text, price real, traders real)
     ON CONFLICT (sku, day, side) DO UPDATE SET price = scorer_prices.price + EXCLUDED.price,
       traders = scorer_prices.traders + EXCLUDED.traders, samples = scorer_prices.samples + 1`,
    [JSON.stringify(rows)]);
}

let scores = new Map(), days = 0;

async function save() {
  const batch = fills; fills = new Map();
  const rows = [...batch].map(([k, n]) => { const [sku, side] = k.split("\n"); return { sku, side, n }; });
  try {
    if (rows.length) await pool.query(
      `INSERT INTO scorer_fills SELECT sku, current_date, side, n
       FROM jsonb_to_recordset($1::jsonb) AS t(sku text, side text, n real)
       ON CONFLICT (sku, day, side) DO UPDATE SET n = scorer_fills.n + EXCLUDED.n`, [JSON.stringify(rows)]);
  } catch (e) {
    for (const [k, n] of batch) fills.set(k, (fills.get(k) || 0) + n);
    throw e;
  }
}

async function recompute() {
  watched = new Set((await pool.query("SELECT sku FROM proxy_skus")).rows.map((r) => r.sku));
  const up = await pool.query("SELECT coalesce(sum(minutes),0) m FROM scorer_uptime WHERE day > current_date - 14");
  days = Number(up.rows[0].m) / 1440;
  const r = await pool.query(`
    SELECT s.sku, s.gap, s.traders, coalesce(f.buys,0) buys, coalesce(f.sells,0) sells FROM
    (SELECT sku,
       sum(price) FILTER (WHERE side='sell') / sum(samples) FILTER (WHERE side='sell')
         - sum(price) FILTER (WHERE side='buy') / sum(samples) FILTER (WHERE side='buy') gap,
       least(sum(traders) FILTER (WHERE side='buy') / sum(samples) FILTER (WHERE side='buy'),
             sum(traders) FILTER (WHERE side='sell') / sum(samples) FILTER (WHERE side='sell')) traders
     FROM scorer_prices WHERE day > current_date - 14 GROUP BY sku
     HAVING count(DISTINCT side) = 2) s
    LEFT JOIN (SELECT sku, sum(n) FILTER (WHERE side='buy') buys, sum(n) FILTER (WHERE side='sell') sells
       FROM scorer_fills WHERE day > current_date - 14 GROUP BY sku) f USING (sku)`);
  const next = new Map();
  for (const x of r.rows) {
    const d = Math.max(days, 1), buysPerDay = x.buys / d, sellsPerDay = x.sells / d;
    const rate = Math.min(buysPerDay, sellsPerDay);       // a trade needs a buy and a sale
    const margin = x.gap - 0.22;                          // one scrap better on each side
    const enough = margin >= (rate >= POPULAR_PER_DAY ? MIN_POPULAR : MIN_OTHER) - 1e-6;
    const score = enough ? margin * rate * Math.min(1, x.traders / 3) : 0;
    next.set(x.sku, { score: +score.toFixed(4), marginRef: +margin.toFixed(2), buysPerDay: +buysPerDay.toFixed(2), sellsPerDay: +sellsPerDay.toFixed(2) });
  }
  scores = next;
}

function connect() {
  const ws = new WebSocket(WS_URL, { maxPayload: 64 * 1024 * 1024 });
  let alive = true;
  const ping = setInterval(() => { if (!alive) return ws.terminate(); alive = false; ws.ping(); }, 30000);
  ws.on("open", () => console.log("websocket open"));
  ws.on("pong", () => { alive = true; });
  ws.on("message", (raw) => {
    alive = true;
    try {
      for (const e of [].concat(JSON.parse(raw))) {
        if (e.event === "listing-update") onUpdate(e.payload);
        else if (e.event === "listing-delete") onDelete(e.payload);
      }
    } catch (err) { console.error("bad message", err.message); }
  });
  ws.on("error", (e) => console.error("ws", e.message));
  ws.on("close", () => { clearInterval(ping); gone.clear(); setTimeout(connect, 5000); });
}

let lastKeyRef = 0;

async function runPricer() {
  let keyRef = 0;
  try {
    const key = await (await fetch("https://pricedb.io/api/item/5021;6", { signal: AbortSignal.timeout(15000) })).json();
    keyRef = Number(key.sell && key.sell.metal);
  } catch (err) {
    console.log("key price fetch failed:", err.message);
  }
  if (keyRef > 20) lastKeyRef = keyRef;
  else if (lastKeyRef) keyRef = lastKeyRef; // keep the last good one
  else throw new Error("no key price");
  const n = await pricer.run(pool, keyRef, OWN, (name) => {
    const x = scores.get(name) || { buysPerDay: 0, sellsPerDay: 0 };
    const rate = Math.min(x.buysPerDay, x.sellsPerDay);
    const traction = days < READY_DAYS ? "normal" : rate >= POPULAR_PER_DAY ? "popular" : x.sellsPerDay < 0.2 ? "slow" : "normal";
    return { traction, buysPerDay: x.buysPerDay, sellsPerDay: x.sellsPerDay };
  });
  console.log("priced", n, "war paints");
  const k = await kits.run(pool, keyRef, OWN, (name) => {
    const x = scores.get(name);
    return days >= READY_DAYS && x && Math.min(x.buysPerDay, x.sellsPerDay) >= POPULAR_PER_DAY ? 0.05 : 0.15;
  });
  console.log("priced", k.kits, "killstreak items,", k.changed, "changed");
}

async function prices() {
  const r = await pool.query("SELECT * FROM pricer_prices");
  return { items: Object.fromEntries(r.rows.map(({ sku, ...p }) => [sku, p])) };
}

const safe = (fn) => () => fn().catch((e) => console.error("error:", e.message));
let ticks = 0;
async function tick() { // every 10 minutes
  await pool.query(`INSERT INTO scorer_uptime VALUES (current_date, 10)
    ON CONFLICT (day) DO UPDATE SET minutes = scorer_uptime.minutes + 10`);
  if (++ticks % 6 === 0) {
    await seedLive();
    await samplePrices();
  }
  await save();
  await recompute();
  console.log("watching", watched.size, "items,", live.size, "live listings,", days.toFixed(1), "days of data");
}

async function main() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS scorer_fills (sku text, day date, side text, n real, PRIMARY KEY (sku, day, side));
    CREATE TABLE IF NOT EXISTS scorer_prices (sku text, day date, side text, price real, traders real, samples int, PRIMARY KEY (sku, day, side));
    CREATE TABLE IF NOT EXISTS scorer_uptime (day date PRIMARY KEY, minutes int);`);
  await pricer.init(pool);
  await kits.init(pool);
  await recompute();
  await seedLive();
  connect();
  setTimeout(safe(runPricer), MIN);
  setInterval(safe(runPricer), 60 * MIN);
  setInterval(judge, MIN);
  setInterval(safe(tick), 10 * MIN);
  http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const send = (body) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
    const ready = days >= READY_DAYS;
    if (u.pathname === "/prices") {
      return prices().then(send, (e) => { res.statusCode = 502; send({ error: e.message }); });
    }
    if (u.pathname === "/score") {
      const s = scores.get(u.searchParams.get("name"));
      return send({ ready, days: +days.toFixed(1), ...(s || { score: 0 }) });
    }
    if (u.pathname === "/top") {
      return send({ ready, days: +days.toFixed(1), items: [...scores].sort((a, b) => b[1].score - a[1].score)
        .slice(0, Number(u.searchParams.get("n")) || 140).map(([name, s]) => ({ name, ...s })) });
    }
    send({ ok: true, watched: watched.size, live: live.size, days: +days.toFixed(1) });
  }).listen(env.PORT || 3000);
}
process.once("SIGTERM", () => save().finally(() => process.exit(0)));
main().catch((e) => { console.error("startup failed:", e.message); process.exit(1); });
