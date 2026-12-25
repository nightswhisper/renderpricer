// Live backpack quotes become a trade sheet.
// Keys and refs stay a pair. Ref totals are only used to compare quotes.
// Most combos share one base price. A combo keeps its own price only when
// the listings for THIS item pay more than a key above that base.
// History can replace a one-scan spike, or keep a premium that vanished today.
// It never blends into a new keys+ref pair.

const { allCombos } = require("./combos");

const FLOOR_GAP_KEYS = 1;
const HISTORY_DAYS = 7;
const SPIKE_PCT = 0.2;
const DAYS_TO_OVERRIDE = 3;
const DAYS_TO_KEEP = 2;
// One trader naming a combo is not a market. A premium needs two independent quotes.
const MIN_PREMIUM_SAMPLES = 2;

function pair(keys, metal) {
  return {
    keys: Math.round(Number(keys) || 0),
    metal: Math.round((Number(metal) || 0) * 100) / 100,
  };
}

function refOf(quote, keyRef) {
  return pair(quote.keys, quote.metal).keys * Number(keyRef) + pair(quote.keys, quote.metal).metal;
}

function lowerMiddle(rows, keyRef) {
  const sorted = rows.slice().sort((a, b) => refOf(a, keyRef) - refOf(b, keyRef));
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

function dayKey(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return String(date || "").slice(0, 10);
  return d.toISOString().slice(0, 10);
}

function shiftDay(day, delta) {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function votes(rows, side, keyRef) {
  const byTrader = new Map();
  rows.forEach((row, index) => {
    const id = row.steamid ? String(row.steamid) : "listing:" + (row.listingId || index);
    const prev = byTrader.get(id);
    if (!prev) {
      byTrader.set(id, row);
      return;
    }
    const better = side === "buy" ? refOf(row, keyRef) > refOf(prev, keyRef) : refOf(row, keyRef) < refOf(prev, keyRef);
    if (better) byTrader.set(id, row);
  });
  return [...byTrader.values()];
}

function quoteOf(rows, side, keyRef) {
  const chosen = votes(rows, side, keyRef);
  if (!chosen.length) return null;
  const picked = lowerMiddle(chosen, keyRef);
  return { ...pair(picked.keys, picked.metal), samples: chosen.length };
}

// Two piles far apart: a lowball cluster and the real one. Prefer the upper
// pile when it is at least twice the lower and has enough listings.
function splitCluster(rows, keyRef) {
  if (rows.length < 6) return null;
  const sorted = rows.slice().sort((a, b) => refOf(a, keyRef) - refOf(b, keyRef));
  const mid = Math.floor(sorted.length / 2);
  const low = refOf(sorted[Math.floor((mid - 1) / 2)] || sorted[0], keyRef);
  const high = refOf(sorted[mid + Math.floor((sorted.length - mid - 1) / 2)], keyRef);
  if (!(low > 0) || high < low * 2) return null;
  const upper = sorted.filter((row) => refOf(row, keyRef) >= high * 0.6);
  if (upper.length < 3) return null;
  return upper;
}

// One base pair, plus the combos whose own quote is more than a key above it.
function classifySide(observations, side, keyRef) {
  const rows = (observations || []).filter((row) => row.side === side && (row.keys > 0 || row.metal > 0));
  const specific = new Map();
  const otherRows = [];
  for (const row of rows) {
    if (row.effect === "OTHER" || row.sheen === "ANY") {
      otherRows.push(row);
      continue;
    }
    const key = row.effect + "\0" + row.sheen;
    if (!specific.has(key)) specific.set(key, []);
    specific.get(key).push(row);
  }

  const quotes = [];
  for (const [key, list] of specific) {
    const quote = quoteOf(list, side, keyRef);
    if (!quote) continue;
    const [effect, sheen] = key.split("\0");
    quotes.push({ effect, sheen, ...quote });
  }
  const otherQuote = quoteOf(splitCluster(otherRows, keyRef) || otherRows, side, keyRef);
  if (!quotes.length && !otherQuote) return { base: null, premiums: [] };
  if (!quotes.length) return { base: { ...otherQuote, source: "live" }, premiums: [] };

  // A real any-combo cluster is the base. Specific quotes near it are the same
  // price; only a quote more than a key above it is a premium. Without this,
  // a handful of "other combos at 5k" lines pull a 4.6k any-combo base up.
  if (otherQuote && (otherQuote.samples || 0) >= 3) {
    const base = { ...pair(otherQuote.keys, otherQuote.metal), samples: otherQuote.samples, source: "live" };
    const baseRef = refOf(base, keyRef);
    const premiums = quotes.filter(
      (row) => (row.samples || 0) >= MIN_PREMIUM_SAMPLES && refOf(row, keyRef) > baseRef + Number(keyRef) * FLOOR_GAP_KEYS + 0.001
    );
    return { base, premiums };
  }

  const floorRef = Math.min(...quotes.map((row) => refOf(row, keyRef)), otherQuote ? refOf(otherQuote, keyRef) : Infinity);
  const ceiling = floorRef + Number(keyRef) * FLOOR_GAP_KEYS;
  const cluster = quotes.filter((row) => refOf(row, keyRef) <= ceiling + 0.001);
  if (otherQuote && refOf(otherQuote, keyRef) <= ceiling + 0.001) cluster.push(otherQuote);
  const base = { ...pair(lowerMiddle(cluster, keyRef).keys, lowerMiddle(cluster, keyRef).metal), samples: cluster.reduce((n, row) => n + (row.samples || 1), 0), source: "live" };
  const baseRef = refOf(base, keyRef);
  const premiums = quotes.filter(
    (row) => (row.samples || 0) >= MIN_PREMIUM_SAMPLES && refOf(row, keyRef) > baseRef + Number(keyRef) * FLOOR_GAP_KEYS + 0.001
  );
  return { base, premiums };
}

function classify(observations, keyRef) {
  return {
    buy: classifySide(observations, "buy", keyRef),
    sell: classifySide(observations, "sell", keyRef),
  };
}

function historyPoints(book) {
  const points = [];
  for (const side of ["buy", "sell"]) {
    const part = book[side];
    if (!part || !part.base) continue;
    points.push({
      effect: "BASE",
      sheen: "ANY",
      side,
      keys: part.base.keys,
      metal: part.base.metal,
      samples: part.base.samples || 0,
      isBase: 1,
    });
    for (const row of part.premiums) {
      points.push({
        effect: row.effect,
        sheen: row.sheen,
        side,
        keys: row.keys,
        metal: row.metal,
        samples: row.samples || 0,
        isBase: 0,
      });
    }
  }
  return points;
}

function recentDays(rows, today) {
  const start = shiftDay(today, -HISTORY_DAYS);
  return (rows || []).filter((row) => row.historyDate >= start && row.historyDate < today);
}

function daysFor(rows, effect, sheen, side) {
  return rows.filter((row) => row.effect === effect && row.sheen === sheen && row.side === side);
}

function closest(days, targetRef, keyRef) {
  return days.slice().sort((a, b) => Math.abs(refOf(a, keyRef) - targetRef) - Math.abs(refOf(b, keyRef) - targetRef) || (b.samples || 0) - (a.samples || 0))[0];
}

function fromHistory(days, keyRef) {
  const med = refOf(lowerMiddle(days, keyRef), keyRef);
  const picked = closest(days, med, keyRef);
  return { ...pair(picked.keys, picked.metal), samples: picked.samples || days.length, source: "history" };
}

function adjustBase(liveBase, days, keyRef) {
  if (liveBase && days.length >= DAYS_TO_OVERRIDE) {
    const med = refOf(lowerMiddle(days, keyRef), keyRef);
    if (med > 0 && Math.abs(refOf(liveBase, keyRef) - med) / med > SPIKE_PCT) return fromHistory(days, keyRef);
  }
  if (!liveBase && days.length >= DAYS_TO_KEEP) return fromHistory(days, keyRef);
  if (!liveBase) return null;
  return { ...pair(liveBase.keys, liveBase.metal), samples: liveBase.samples || 0, source: "live" };
}

function aboveBase(quote, base, keyRef) {
  if (!base) return true;
  return refOf(quote, keyRef) > refOf(base, keyRef) + Number(keyRef) * FLOOR_GAP_KEYS + 0.001;
}

function adjustSide(live, daily, side, keyRef, today) {
  const history = recentDays(daily, today);
  const base = adjustBase(live.base, daysFor(history, "BASE", "ANY", side), keyRef);
  const premiums = [];
  const seen = new Set();

  for (const row of live.premiums) {
    seen.add(row.effect + "\0" + row.sheen);
    const days = daysFor(history, row.effect, row.sheen, side);
    let chosen = { ...pair(row.keys, row.metal), samples: row.samples || 0, source: "live" };
    if (days.length >= DAYS_TO_OVERRIDE) {
      const med = refOf(lowerMiddle(days, keyRef), keyRef);
      if (med > 0 && Math.abs(refOf(row, keyRef) - med) / med > SPIKE_PCT) chosen = fromHistory(days, keyRef);
    }
    if (!aboveBase(chosen, base, keyRef)) continue;
    premiums.push({ effect: row.effect, sheen: row.sheen, ...chosen });
  }

  const keys = new Set(history.filter((row) => row.side === side && row.effect !== "BASE").map((row) => row.effect + "\0" + row.sheen));
  for (const key of keys) {
    if (seen.has(key)) continue;
    const [effect, sheen] = key.split("\0");
    const days = daysFor(history, effect, sheen, side);
    if (days.length < DAYS_TO_KEEP) continue;
    const chosen = fromHistory(days, keyRef);
    if (!aboveBase(chosen, base, keyRef)) continue;
    premiums.push({ effect, sheen, ...chosen });
  }

  return { base, premiums };
}

function applyHistory(book, daily, keyRef, today) {
  const day = today || dayKey(new Date());
  return {
    buy: adjustSide(book.buy, daily, "buy", keyRef, day),
    sell: adjustSide(book.sell, daily, "sell", keyRef, day),
  };
}

// Every combo, both sides. Non-premiums copy the base pair.
function tradeSheet(book) {
  const rows = [];
  for (const side of ["buy", "sell"]) {
    const part = book[side];
    if (!part || !part.base) continue;
    const premium = new Map(part.premiums.map((row) => [row.effect + "\0" + row.sheen, row]));
    for (const combo of allCombos()) {
      const hit = premium.get(combo.effect + "\0" + combo.sheen);
      const src = hit || part.base;
      rows.push({
        effect: combo.effect,
        sheen: combo.sheen,
        side,
        keys: src.keys,
        metal: src.metal,
        isPremium: hit ? 1 : 0,
        samples: src.samples || 0,
        priceSource: src.source === "history" ? "history" : "live",
      });
    }
  }
  return rows;
}

function priceObservations(observations, keyRef, daily, today) {
  const live = classify(observations, keyRef);
  const priced = applyHistory(live, daily || [], keyRef, today || dayKey(new Date()));
  return { live, priced, sheet: tradeSheet(priced), points: historyPoints(live) };
}

module.exports = {
  classify,
  historyPoints,
  applyHistory,
  tradeSheet,
  priceObservations,
  refOf,
  pair,
  FLOOR_GAP_KEYS,
  SPIKE_PCT,
};
