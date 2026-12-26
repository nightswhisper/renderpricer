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

// A new buy or sell level must show on this many of the last 5 days (HOLD_DAYS=1 turns waiting off).
const HOLD_DAYS = Math.min(5, Math.max(1, Number(process.env.HOLD_DAYS) || 3));
const LONE_OUTLIER = 1.25; // a lone top order this far above the next one is not followed

// The buy and sell level of one day, ignoring traders whose habits make them unreliable.
function levels(listings, label) {
  let buys = book(listings, "buy"), sells = book(listings, "sell");
  const usual = buys.filter((b) => label(b.steamid, "buy") !== "highballer");
  if (usual.length >= 2) buys = usual;
  sells = sells.filter((s) => label(s.steamid, "sell") !== "cheap seller");
  if (sells.length > 1 && sells[0].v < sells[1].v * 0.75) sells = sells.slice(1); // lone bait
  // Match the best buy, unless it is a lone order far above everyone else.
  let top = buys[0];
  if (buys.length > 1 && top.v > buys[1].v * LONE_OUTLIER && top.v - buys[1].v >= 9) top = buys[1]; // and at least 1 ref
  return { buys, sells, buy: top ? top.v : null, sell: sells.length ? sells[0].v : null };
}

// 3, 4 or 5 traders in a line before going 1 scrap ahead, by how many are relevant
const lineNeeded = (relevant) => Math.min(5, Math.max(3, 3 + Math.floor((relevant - 3) / 4)));

// days: [today's listings, yesterday's, ...]
function priceItem(days, label, traction) {
  const [today, ...past] = days.map((d) => levels(d, label));
  let lastSell = null;
  if (today.sell === null) {
    const i = past.slice(0, 5).findIndex((p) => p.sell !== null);
    if (i < 0) return { reason: "no sellers" };
    today.sell = past[i].sell;
    today.sells = [];
    lastSell = i + 1;
  }
  if (today.buy === null) return { reason: "no buyers", sell: ref(today.sell) };
  // A new level must hold 3 of the last 5 days. Drops in buy and rises in sell apply at once.
  const held = (side, now, order) => {
    const seen = [now, ...past.slice(0, 4).map((p) => p[side]).filter((v) => v !== null)].sort(order);
    return seen[Math.min(HOLD_DAYS - 1, seen.length - 1)];
  };
  let buy = Math.min(today.buy, held("buy", today.buy, (a, b) => b - a));
  let sell = Math.max(today.sell, held("sell", today.sell, (a, b) => a - b));
  const notes = [buy < today.buy ? "waiting for higher buy to hold" : "match buy"];
  if (lastSell) notes.push("no live sellers, using the sell level from " + lastSell + "d ago");
  else if (sell > today.sell) notes.push("waiting for lower sell to hold");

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

// A trader's reputation comes from how often they are a lone outlier: a buyer far above
// everyone else (highballer), a seller far below everyone else (cheap seller), or far off
// the pack on the other side. Leading the market alongside others is not an outlier.
function reputations(items) {
  const t = new Map();
  const get = (id) => {
    if (!t.has(id)) t.set(id, { skus: new Set(), buys: 0, high: 0, low: 0, sells: 0, cheap: 0, dear: 0 });
    return t.get(id);
  };
  for (const [sku, days] of items) {
    for (const listings of days.values()) {
      const buys = book(listings, "buy"), sells = book(listings, "sell");
      if (buys.length >= 3) {
        const lone = buys[0].v > buys[1].v * LONE_OUTLIER && buys[0].v - buys[1].v >= 9;
        const level = lone ? buys[1].v : buys[0].v; // the real market, without a lone outlier
        buys.forEach((x, i) => {
          const r = get(x.steamid); r.skus.add(sku); r.buys++;
          if (lone && i === 0) r.high++;
          else if (x.v < level * 0.6) r.low++;
        });
      }
      if (sells.length >= 3) {
        const lone = sells[0].v < sells[1].v * 0.75;
        const level = lone ? sells[1].v : sells[0].v;
        sells.forEach((x, i) => {
          const r = get(x.steamid); r.skus.add(sku); r.sells++;
          if (lone && i === 0) r.cheap++;
          else if (x.v > level * 1.5) r.dear++;
        });
      }
    }
  }
  const out = new Map();
  for (const [steamid, r] of t) {
    if (r.skus.size < 3) continue; // one listing seen on many days is not a reputation
    const buyLabel = r.buys >= 8 && r.high / r.buys >= 0.4 ? "highballer" : r.buys >= 8 && r.low / r.buys >= 0.8 ? "lowballer" : "";
    const sellLabel = r.sells >= 8 && r.cheap / r.sells >= 0.4 ? "cheap seller" : r.sells >= 8 && r.dear / r.sells >= 0.8 ? "overpricer" : "";
    out.set(steamid, {
      steamid, items: r.skus.size, buyLabel, sellLabel,
      high_share: r.buys ? r.high / r.buys : null, cheap_share: r.sells ? r.cheap / r.sells : null,
    });
  }
  return out;
}

async function init(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pricer_seen (sku text, steamid text, intent text, day date, c jsonb,
      PRIMARY KEY (sku, steamid, intent, day));
    CREATE TABLE IF NOT EXISTS pricer_prices (sku text PRIMARY KEY, buy real, sell real, buyers int, sellers int,
      buys_per_day real, sells_per_day real, history_days int, reason text, updated_at timestamptz);
    DROP TABLE IF EXISTS pricer_traders;
    CREATE TABLE pricer_traders (steamid text PRIMARY KEY, items int, high_share real, cheap_share real, label text);`);
}

async function run(pool, keyRef, own, stats) {
  // copy today's listings into history inside the database, so nothing is sent back and forth
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM pricer_seen WHERE day = current_date"); // today = live listings only
    await client.query(`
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
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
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
  await pool.query(`INSERT INTO pricer_traders SELECT steamid, items, high_share, cheap_share, label
    FROM jsonb_to_recordset($1::jsonb) AS t(steamid text, items int, high_share real, cheap_share real, label text)`,
    [JSON.stringify(traders)]);
  return prices.length;
}

module.exports = { init, run, priceItem, reputations, levels };
