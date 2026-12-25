const { normalize, cutTail } = require("./normalize");

const EFFECTS = [
  ["FIRE HORNS", "Fire Horns"],
  ["FIREHORNS", "Fire Horns"],
  ["TORNADO", "Tornado"],
  ["CEREBRAL DISCHARGE", "Cerebral Discharge"],
  ["CEREBRAL", "Cerebral Discharge"],
  ["HYPNO BEAM", "Hypno Beam"],
  ["HYPNOBEAM", "Hypno Beam"],
  ["INCINERATOR", "Incinerator"],
  ["SINGULARITY", "Singularity"],
  ["FLAMES", "Flames"],
  ["FLAME", "Flames"],
  ["OTHERS", "OTHER"],
  ["OTHER", "OTHER"],
  ["HYPNO", "Hypno Beam"],
  ["TOR", "Tornado"],
  ["FH", "Fire Horns"],
  ["CD", "Cerebral Discharge"],
  ["INC", "Incinerator"],
  ["SING", "Singularity"],
  ["HB", "Hypno Beam"],
];

const SHEENS = [
  ["TEAM SHINE", "Team Shine"],
  ["TEAMSHINE", "Team Shine"],
  ["VILLAINOUS VIOLET", "Villainous Violet"],
  ["DEADLY DAFFODIL", "Deadly Daffodil"],
  ["AGONIZING EMERALD", "Agonizing Emerald"],
  ["MEAN GREEN", "Mean Green"],
  ["HOT ROD", "Hot Rod"],
  ["HOTROD", "Hot Rod"],
  ["MANNDARIN", "Mandarin"],
  ["MANDARIN", "Mandarin"],
  ["DAFFODIL", "Deadly Daffodil"],
  ["EMERALD", "Agonizing Emerald"],
  ["VIOLET", "Villainous Violet"],
  ["TS", "Team Shine"],
  ["VV", "Villainous Violet"],
  ["HR", "Hot Rod"],
  ["MG", "Mean Green"],
  ["AE", "Agonizing Emerald"],
  ["DD", "Deadly Daffodil"],
  ["MANN", "Mandarin"],
  ["MAN", "Mandarin"],
];

const EFFECT_BY_ALIAS = new Map(EFFECTS);
const SHEEN_BY_ALIAS = new Map(SHEENS);

function aliasPattern(pairs) {
  return pairs
    .map(([alias]) => alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+"))
    .sort((a, b) => b.length - a.length)
    .join("|");
}

const EFFECT_RE = new RegExp("^(?:" + aliasPattern(EFFECTS) + ")(?![A-Z])", "i");
const SHEEN_RE = new RegExp("^(?:" + aliasPattern(SHEENS) + ")(?![A-Z])", "i");
const PRICE_RE = /^(?:LISTED(?:\s+PRICE)?|(\d+(?:\.\d+)?)\s*KEYS?(?:\s*(\d+(?:\.\d+)?)\s*R(?:EF)?)?|(\d+(?:\.\d+)?)\s*K(?:\s*(\d+(?:\.\d+)?)\s*R(?:EF)?)?|(\d+(?:\.\d+)?)\s*R(?:EF)?)(?![A-Z])/i;

function lookup(map, text) {
  const key = text.toUpperCase().replace(/\s+/g, " ").trim();
  if (map.has(key)) return map.get(key);
  const tight = key.replace(/\s+/g, "");
  if (map.has(tight)) return map.get(tight);
  return null;
}

function parsePrice(token) {
  const m = PRICE_RE.exec(token);
  if (!m || m[0].length !== token.length) return null;
  if (/^LISTED/.test(token)) return { keys: null, metal: null, listed: true };
  let keys = 0;
  let metal = 0;
  if (m[1] != null) {
    keys = Number(m[1]);
    metal = m[2] != null ? Number(m[2]) : 0;
  } else if (m[3] != null) {
    keys = Number(m[3]);
    metal = m[4] != null ? Number(m[4]) : 0;
  } else if (m[5] != null) {
    metal = Number(m[5]);
  }
  return { keys, metal, listed: false };
}

function tokenize(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "/") {
      tokens.push({ type: "slash" });
      i += 1;
      continue;
    }
    if (c === " " || c === "+" || c === ":" || c === "." || c === "'") {
      i += 1;
      continue;
    }
    const prev = i > 0 ? text[i - 1] : "";
    const atBoundary = i === 0 || !/[A-Z0-9]/.test(prev);
    if (!atBoundary) {
      i += 1;
      continue;
    }
    const rest = text.slice(i);
    const price = PRICE_RE.exec(rest);
    const effect = EFFECT_RE.exec(rest);
    const sheen = SHEEN_RE.exec(rest);
    const candidates = [];
    if (price) candidates.push({ len: price[0].length, type: "price", raw: price[0] });
    if (effect) candidates.push({ len: effect[0].length, type: "effect", raw: effect[0] });
    if (sheen) candidates.push({ len: sheen[0].length, type: "sheen", raw: sheen[0] });
    if (!candidates.length) {
      i += 1;
      continue;
    }
    candidates.sort((a, b) => b.len - a.len);
    const best = candidates[0];
    if (best.type === "price") tokens.push({ type: "price", price: parsePrice(best.raw) });
    else if (best.type === "effect") tokens.push({ type: "effect", name: lookup(EFFECT_BY_ALIAS, best.raw) });
    else tokens.push({ type: "sheen", name: lookup(SHEEN_BY_ALIAS, best.raw) });
    i += best.len;
  }
  return tokens;
}

function parseDescription(raw) {
  const text = cutTail(normalize(raw));
  const tokens = tokenize(text);
  const rows = [];
  let currentEffects = [];
  let currentSheens = [];
  let effectsBuf = [];
  let sheensBuf = [];
  let slash = false;

  function emit(price) {
    const effects = effectsBuf.length ? effectsBuf : currentEffects;
    if (!effects.length || !price) {
      effectsBuf = [];
      sheensBuf = [];
      slash = false;
      return;
    }
    const other = effects.length === 1 && effects[0] === "OTHER";
    let sheens;
    if (sheensBuf.length) sheens = sheensBuf;
    else if (other) sheens = ["ANY"];
    else if (currentSheens.length) sheens = currentSheens.slice();
    else sheens = ["ANY"];
    for (const effect of effects) {
      for (const sheen of sheens) {
        rows.push({ effect, sheen, keys: price.keys, metal: price.metal, listed: price.listed, source: "description" });
      }
    }
    if (!other) currentEffects = effects.slice();
    if (sheensBuf.length && !other) currentSheens = sheensBuf.slice();
    effectsBuf = [];
    sheensBuf = [];
    slash = false;
  }

  for (const tok of tokens) {
    if (tok.type === "slash") {
      slash = true;
      continue;
    }
    if (tok.type === "effect") {
      if (slash && effectsBuf.length && !sheensBuf.length) effectsBuf.push(tok.name);
      else {
        effectsBuf = [tok.name];
        sheensBuf = [];
      }
      slash = false;
      continue;
    }
    if (tok.type === "sheen") {
      if (slash && sheensBuf.length) sheensBuf.push(tok.name);
      else sheensBuf = [tok.name];
      slash = false;
      continue;
    }
    if (tok.type === "price") emit(tok.price);
  }

  const seen = new Set();
  const unique = [];
  for (const row of rows) {
    const key = row.effect + "\0" + row.sheen;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(row);
  }
  return unique;
}

// A listing that is one physical kit/weapon: the price is the listing price,
// the combo is the item's own sheen + killstreaker attributes.
function fromAttributes(effect, sheen, keys, metal) {
  const effectName = lookup(EFFECT_BY_ALIAS, String(effect || "")) || null;
  const sheenName = lookup(SHEEN_BY_ALIAS, String(sheen || "")) || null;
  if (!effectName || !sheenName || effectName === "OTHER") return null;
  return {
    effect: effectName,
    sheen: sheenName,
    keys: Number(keys) || 0,
    metal: Number(metal) || 0,
    listed: false,
    source: "attributes",
  };
}

module.exports = { parseDescription, fromAttributes, tokenize, EFFECTS, SHEENS };
