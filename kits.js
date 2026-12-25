// Killstreak pricing: your own combo reader and sheet rules (ks/), plus reputation and a profit floor.
const { listingsToObservations } = require("./ks/listings");
const { priceObservations, refOf } = require("./ks/price");

async function init(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pricer_ks_daily (sku text, history_date date, effect text, sheen text, side text,
      keys_price int, ref_price real, samples int, PRIMARY KEY (sku, history_date, effect, sheen, side));
    CREATE TABLE IF NOT EXISTS pricer_ks_prices (sku text, effect text, sheen text, side text, keys_price int,
      ref_price real, is_premium int, samples int, price_source text, updated_at timestamptz,
      PRIMARY KEY (sku, effect, sheen, side));`);
}

// never buy a combo for more than (1 - margin) of what it sells for
function limitBuys(sheet, keyRef, margin) {
  const sells = new Map(sheet.filter((r) => r.side === "sell").map((r) => [r.effect + r.sheen, refOf(r, keyRef)]));
  for (const r of sheet) {
    if (r.side !== "buy") continue;
    const cap = sells.get(r.effect + r.sheen) * (1 - margin);
    if (refOf(r, keyRef) <= cap + 0.001 || !(cap > 0)) continue;
    r.priceSource = "capped";
    r.keys = Math.floor(cap / keyRef);
    const s = Math.floor((cap - r.keys * keyRef) * 9);
    r.metal = Math.floor(s / 9) + Math.round((s % 9) * 11) / 100;
  }
  return sheet;
}

const last = new Map(); // sku -> what was last written, so unchanged items send nothing

async function run(pool, keyRef, own, margin) {
  const bad = new Set((await pool.query("SELECT steamid FROM pricer_traders WHERE label LIKE '%cheap seller%'")).rows.map((r) => r.steamid));
  const r = await pool.query("SELECT sku, data FROM proxy_listings WHERE sku LIKE '%Killstreak%'");
  const items = new Map();
  for (const { sku, data } of r.rows) {
    const id = String(data.steamid);
    if (own.has(id) || (data.intent === "sell" && bad.has(id))) continue;
    if (!items.has(sku)) items.set(sku, []);
    items.get(sku).push(data);
  }
  const h = await pool.query(`SELECT sku, to_char(history_date, 'YYYY-MM-DD') "historyDate", effect, sheen, side,
    keys_price keys, ref_price metal, samples FROM pricer_ks_daily WHERE history_date > current_date - 8`);
  const history = new Map();
  for (const row of h.rows) {
    if (!history.has(row.sku)) history.set(row.sku, []);
    history.get(row.sku).push(row);
  }
  const today = (await pool.query("SELECT to_char(current_date, 'YYYY-MM-DD') d")).rows[0].d;

  let changed = 0;
  for (const [sku, listings] of items) {
    const obs = listingsToObservations({ listings }, { name: sku, keyRef });
    const { sheet, points } = priceObservations(obs, keyRef, history.get(sku) || [], today);
    limitBuys(sheet, keyRef, margin(sku));
    const stamp = today + JSON.stringify([sheet, points]);
    if (!sheet.length || last.get(sku) === stamp) continue;
    await pool.query(`INSERT INTO pricer_ks_daily
      SELECT $1, $2::date, effect, sheen, side, keys, metal, samples
      FROM jsonb_to_recordset($3::jsonb) AS t(effect text, sheen text, side text, keys int, metal real, samples int)
      ON CONFLICT (sku, history_date, effect, sheen, side) DO UPDATE SET keys_price = EXCLUDED.keys_price,
        ref_price = EXCLUDED.ref_price, samples = EXCLUDED.samples`, [sku, today, JSON.stringify(points)]);
    await pool.query(`INSERT INTO pricer_ks_prices
      SELECT $1, effect, sheen, side, keys, metal, "isPremium", samples, "priceSource", now()
      FROM jsonb_to_recordset($2::jsonb) AS t(effect text, sheen text, side text, keys int, metal real,
        "isPremium" int, samples int, "priceSource" text)
      ON CONFLICT (sku, effect, sheen, side) DO UPDATE SET keys_price = EXCLUDED.keys_price,
        ref_price = EXCLUDED.ref_price, is_premium = EXCLUDED.is_premium, samples = EXCLUDED.samples,
        price_source = EXCLUDED.price_source, updated_at = now()`, [sku, JSON.stringify(sheet)]);
    last.set(sku, stamp);
    changed++;
  }
  await pool.query("DELETE FROM pricer_ks_daily WHERE history_date < current_date - 30");
  return { kits: items.size, changed };
}

module.exports = { init, run };
