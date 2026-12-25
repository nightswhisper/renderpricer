// War paint pricer. Works in scrap (1 ref = 9) and keeps its own pricer_* tables.
const scrap = (ref) => Math.round(ref * 9);
const ref = (s) => Math.floor(s / 9) + Math.round((s % 9) * 11) / 100;
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

// one price per trader (their best), best first
function book(listings, side) {
  const best = new Map();
  const better = (a, b) => (side === "buy" ? a > b : a < b);
  for (const l of listings) {
    if (l.intent === side && (!best.has(l.steamid) || better(l.v, best.get(l.steamid)))) best.set(l.steamid, l.v);
  }
  return [...best].map(([steamid, v]) => ({ steamid, v })).sort((a, b) => (side === "buy" ? b.v - a.v : a.v - b.v));
}

// The buy and sell level of one day, ignoring traders whose habits make them unreliable.
function levels(listings, label) {
  let buys = book(listings, "buy"), sells = book(listings, "sell");
  const usual = buys.filter((b) => label(b.steamid, "buy") !== "highballer");
  if (usual.length >= 2) buys = usual;
  sells = sells.filter((s) => label(s.steamid, "sell") !== "cheap seller");
  if (sells.length > 1 && sells[0].v < sells[1].v * 0.75) sells = sells.slice(1); // lone bait
  return {
    buys, sells,
    buy: buys.length ? buys[Math.min(1, buys.length - 1)].v : null, // second highest
    sell: sells.length ? sells[0].v : null,
  };
}

// 3, 4 or 5 traders in a line before going 1 scrap ahead, by how many are relevant
const lineNeeded = (relevant) => Math.min(5, Math.max(3, 3 + Math.floor((relevant - 3) / 4)));

// days: [today's listings, yesterday's, ...]
function priceItem(days, label, traction) {
  const [today, ...past] = days.map((d) => levels(d, label));
  if (today.sell === null) return { reason: "no sellers" };
  if (today.buy === null) return { reason: "no buyers", sell: ref(today.sell) };
  // A new level must hold 3 of the last 5 days. Drops in buy and rises in sell apply at once.
  const held = (side, now, order) => {
    const seen = [now, ...past.slice(0, 4).map((p) => p[side]).filter((v) => v !== null)].sort(order);
    return seen[Math.min(2, seen.length - 1)];
  };
  let buy = Math.min(today.buy, held("buy", today.buy, (a, b) => b - a));
  let sell = Math.max(today.sell, held("sell", today.sell, (a, b) => a - b));
  const notes = [buy < today.buy ? "waiting for higher buy to hold" : "match buy"];
  if (sell > today.sell) notes.push("waiting for lower sell to hold");

  const minProfit = (s) => (traction === "popular" ? 3 : Math.ceil(s * (traction === "slow" ? 0.25 : 0.15)));
  if (buy > sell - minProfit(sell)) { buy = sell - minProfit(sell); notes[0] = "held at profit limit"; }
  else {
    const line = today.buys.filter((b) => b.v === buy).length;
    const relevant = today.buys.filter((b) => b.v >= buy * 0.8).length;
    if (line >= lineNeeded(relevant) && buy + 1 <= sell - minProfit(sell)) { buy += 1; notes[0] = "1 scrap ahead of a line"; }
  }
  const sellLine = today.sells.filter((s) => s.v === sell).length;
  const sellRelevant = today.sells.filter((s) => s.v <= sell * 1.2).length;
  if (sellLine >= lineNeeded(sellRelevant) && sell - 1 - minProfit(sell - 1) >= buy) sell -= 1;
  if (buy <= 0) return { reason: "too cheap to trade", sell: ref(sell) };
  if (past.length < 2) notes.push("new: under 3 days of history");
  return { buy: ref(buy), sell: ref(sell), buyers: today.buys.length, sellers: today.sells.length, reason: notes.join("; ") };
}

// How each trader usually prices compared with everyone else on the same item and day.
function reputations(items) {
  const t = new Map();
  for (const days of items.values()) {
    for (const listings of days.values()) {
      for (const side of ["buy", "sell"]) {
        const b = book(listings, side);
        if (b.length < 3) continue;
        const mid = median(b.map((x) => x.v));
        for (const { steamid, v } of b) {
          if (!t.has(steamid)) t.set(steamid, { buy: [], sell: [] });
          t.get(steamid)[side].push(v / mid);
        }
      }
    }
  }
  const avg = (a) => (a.length >= 8 ? a.reduce((x, y) => x + y, 0) / a.length : null);
  const out = new Map();
  for (const [steamid, x] of t) {
    const buy = avg(x.buy), sell = avg(x.sell);
    const buyLabel = buy === null ? "" : buy > 1.2 ? "highballer" : buy < 0.7 ? "lowballer" : "";
    const sellLabel = sell === null ? "" : sell < 0.8 ? "cheap seller" : sell > 1.3 ? "overpricer" : "";
    out.set(steamid, { steamid, buy_ratio: buy, sell_ratio: sell, listings: x.buy.length + x.sell.length, buyLabel, sellLabel });
  }
  return out;
}

async function init(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pricer_seen (sku text, steamid text, intent text, day date, c jsonb,
      PRIMARY KEY (sku, steamid, intent, day));
    CREATE TABLE IF NOT EXISTS pricer_prices (sku text PRIMARY KEY, buy real, sell real, buyers int, sellers int,
      buys_per_day real, sells_per_day real, history_days int, reason text, updated_at timestamptz);
    CREATE TABLE IF NOT EXISTS pricer_traders (steamid text PRIMARY KEY, buy_ratio real, sell_ratio real,
      listings int, label text);`);
}

async function run(pool, keyRef, own, stats) {
  // copy today's listings into history inside the database, so nothing is sent back and forth
  await pool.query(`
    INSERT INTO pricer_seen
    SELECT DISTINCT ON (sku, data->>'steamid', data->>'intent')
      sku, data->>'steamid', data->>'intent', current_date, data->'currencies'
    FROM proxy_listings
    WHERE sku LIKE '%War Paint%' AND sku NOT LIKE '%Killstreak%' AND data->'currencies'->>'usd' IS NULL
      AND data->>'steamid' IS NOT NULL
    ORDER BY sku, data->>'steamid', data->>'intent',
      (CASE WHEN data->>'intent' = 'buy' THEN -1 ELSE 1 END) *
      (coalesce((data->'currencies'->>'keys')::real, 0) * $1::real + coalesce((data->'currencies'->>'metal')::real, 0))
    ON CONFLICT (sku, steamid, intent, day) DO UPDATE SET c = EXCLUDED.c`, [keyRef]);
  await pool.query("DELETE FROM pricer_seen WHERE day <= current_date - 14");

  const r = await pool.query("SELECT sku, steamid, intent, current_date - day AS age, c FROM pricer_seen");
  const items = new Map(); // sku -> age in days -> listings
  for (const { sku, steamid, intent, age, c } of r.rows) {
    if (own.has(steamid) || !c) continue;
    if (!items.has(sku)) items.set(sku, new Map());
    const days = items.get(sku);
    if (!days.has(age)) days.set(age, []);
    days.get(age).push({ steamid, intent, v: scrap((c.keys || 0) * keyRef + (c.metal || 0)) });
  }
  const rep = reputations(items);
  const label = (id, side) => rep.get(id)?.[side + "Label"] || "";

  const prices = [];
  for (const [sku, days] of items) {
    if (!days.has(0)) continue;
    const s = stats(sku); // { traction, buysPerDay, sellsPerDay }
    const ordered = [...days.keys()].sort((a, b) => a - b).map((a) => days.get(a));
    const p = priceItem(ordered, label, s.traction);
    prices.push({ sku, ...p, history_days: ordered.length, buys_per_day: s.buysPerDay, sells_per_day: s.sellsPerDay });
  }
  await pool.query(`
    INSERT INTO pricer_prices
    SELECT sku, buy, sell, buyers, sellers, buys_per_day, sells_per_day, history_days, reason, now()
    FROM jsonb_to_recordset($1::jsonb) AS t(sku text, buy real, sell real, buyers int, sellers int,
      buys_per_day real, sells_per_day real, history_days int, reason text)
    ON CONFLICT (sku) DO UPDATE SET buy = EXCLUDED.buy, sell = EXCLUDED.sell, buyers = EXCLUDED.buyers,
      sellers = EXCLUDED.sellers, buys_per_day = EXCLUDED.buys_per_day, sells_per_day = EXCLUDED.sells_per_day,
      history_days = EXCLUDED.history_days, reason = EXCLUDED.reason, updated_at = now()`, [JSON.stringify(prices)]);
  await pool.query("DELETE FROM pricer_prices WHERE updated_at < now() - interval '1 day'");

  const traders = [...rep.values()].filter((t) => t.buyLabel || t.sellLabel)
    .map((t) => ({ ...t, label: [t.buyLabel, t.sellLabel].filter(Boolean).join(", ") }));
  await pool.query("DELETE FROM pricer_traders");
  await pool.query(`INSERT INTO pricer_traders SELECT steamid, buy_ratio, sell_ratio, listings, label
    FROM jsonb_to_recordset($1::jsonb) AS t(steamid text, buy_ratio real, sell_ratio real, listings int, label text)`,
    [JSON.stringify(traders)]);
  return prices.length;
}

module.exports = { init, run, priceItem };
