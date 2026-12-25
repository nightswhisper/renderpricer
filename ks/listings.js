const { parseDescription } = require("./parseDescription");

// Confirmed against a live Rocket Launcher kit snapshot:
// 2013 = 2002 Fire Horns, 2004 Tornado, 2007 Incinerator.
// 2014 = 1 Team Shine on a listing whose description says that combo is the listed price.
// The other ids are the schema order that those confirmed values sit in.
const EFFECT_BY_ID = {
  2002: "Fire Horns",
  2003: "Cerebral Discharge",
  2004: "Tornado",
  2005: "Flames",
  2006: "Singularity",
  2007: "Incinerator",
  2008: "Hypno Beam",
  1: "Fire Horns",
  2: "Cerebral Discharge",
  3: "Tornado",
  4: "Flames",
  5: "Singularity",
  6: "Incinerator",
  7: "Hypno Beam",
};

const SHEEN_BY_ID = {
  1: "Team Shine",
  2: "Deadly Daffodil",
  3: "Mandarin",
  4: "Mean Green",
  5: "Agonizing Emerald",
  6: "Villainous Violet",
  7: "Hot Rod",
};

// Professional killstreak kit fabricators show up inside the kit snapshot. Never price them.
const FABRICATOR_DEFINDEX = new Set([5726, 5727, 5728]);

function attrNum(item, defindex) {
  const attrs = (item && item.attributes) || [];
  const hit = attrs.find((row) => Number(row.defindex) === defindex);
  if (!hit || hit.float_value == null || hit.float_value === "") return null;
  const n = Number(hit.float_value);
  return Number.isFinite(n) ? n : null;
}

function toScrap(ref) {
  return Math.round(Number(ref) * 9);
}

function fromScrap(units) {
  const abs = Math.abs(Math.trunc(Number(units) || 0));
  const refs = Math.floor(abs / 9);
  const scrap = abs % 9;
  return Math.round((refs + scrap * 0.11) * 100) / 100;
}

function currenciesOf(listing, keyRef) {
  const c = (listing && listing.currencies) || {};
  const keys = Number(c.keys) || 0;
  const metal = Number(c.metal) || 0;
  if (keys > 0 || metal > 0) return { keys, metal };
  const usd = Number(c.usd) || 0;
  if (!(usd > 0) || !(Number(keyRef) > 0)) return null;
  // backpack.tf cash listings are quoted at about half a key per dollar.
  const asKeys = usd * 0.5;
  const whole = Math.floor(asKeys + 1e-9);
  const metalPart = fromScrap(toScrap((asKeys - whole) * keyRef));
  if (!(whole > 0 || metalPart > 0)) return null;
  return { keys: whole, metal: metalPart };
}

function attributeCombo(item) {
  const effect = EFFECT_BY_ID[attrNum(item, 2013)];
  const sheen = SHEEN_BY_ID[attrNum(item, 2014)];
  if (!effect || !sheen) return null;
  return { effect, sheen };
}

function row(ctx, listing, effect, sheen, keys, metal, isListed, source, side) {
  return {
    weaponSku: ctx.name,
    weaponName: ctx.weapon,
    kind: ctx.kind,
    effect,
    sheen,
    side,
    keys: Math.round(Number(keys) || 0),
    metal: Math.round((Number(metal) || 0) * 100) / 100,
    isListed: isListed ? 1 : 0,
    source,
    listingId: listing.item && listing.item.id != null ? String(listing.item.id) : null,
    steamid: listing.steamid ? String(listing.steamid) : null,
  };
}

function observationsFromListing(listing, ctx) {
  const item = (listing && listing.item) || {};
  if (FABRICATOR_DEFINDEX.has(Number(item.defindex))) return [];
  const tier = attrNum(item, 2025);
  if (tier != null && tier !== 3) return [];
  const side = listing.intent === "buy" || listing.intent === "sell" ? listing.intent : null;
  if (!side) return [];
  const currencies = currenciesOf(listing, ctx && ctx.keyRef);
  if (!currencies) return [];

  const described = parseDescription(listing.details || "");
  const rows = [];
  for (const parsed of described) {
    const keys = parsed.listed ? currencies.keys : parsed.keys;
    const metal = parsed.listed ? currencies.metal : parsed.metal;
    if (keys == null) continue;
    if (!(keys > 0 || metal > 0)) continue;
    rows.push(row(ctx, listing, parsed.effect, parsed.sheen, keys, metal, parsed.listed, "description", side));
  }

  // "TS Fire Horns ~less for other combos~" names a combo but gives no price.
  // The listing price is not that combo's price. Treat it as any-combo.
  const vague = !described.length && /other\s*combo|less\s*for/i.test(listing.details || "");

  const attr = attributeCombo(item);
  if (!vague && attr && !rows.some((r) => r.effect === attr.effect && r.sheen === attr.sheen)) {
    rows.push(row(ctx, listing, attr.effect, attr.sheen, currencies.keys, currencies.metal, false, "attributes", side));
  }

  // A listing that names no combo is an any-combo quote. Dropping these is how a
  // single "TS Fire Horns" buy at 8 keys becomes the price for every sheen while
  // the real any-combo buys at 3.57 are invisible.
  if (!rows.length) {
    rows.push(row(ctx, listing, "OTHER", "ANY", currencies.keys, currencies.metal, false, "any", side));
  }
  return rows;
}

function listingsToObservations(snapshot, ctx) {
  const listings = (snapshot && snapshot.listings) || [];
  const out = [];
  for (const listing of listings) out.push(...observationsFromListing(listing, ctx));
  return out;
}

module.exports = {
  listingsToObservations,
  observationsFromListing,
  EFFECT_BY_ID,
  SHEEN_BY_ID,
  FABRICATOR_DEFINDEX,
};
