// Mathematical bold / sans-bold letters used in backpack.tf bot descriptions,
// plus fullwidth. Italic serif is skipped (it has holes and bots don't use it).
const LETTER_BLOCKS = [
  [0x1d400, 26, "A"],
  [0x1d41a, 26, "a"],
  [0x1d5d4, 26, "A"],
  [0x1d5ee, 26, "a"],
  [0x1d608, 26, "A"],
  [0x1d622, 26, "a"],
  [0x1d63c, 26, "A"],
  [0x1d656, 26, "a"],
  [0x1d670, 26, "A"],
  [0x1d68a, 26, "a"],
  [0xff21, 26, "A"],
  [0xff41, 26, "a"],
];

const DIGIT_BLOCKS = [0x1d7ce, 0x1d7d8, 0x1d7e2, 0x1d7ec, 0x1d7f6, 0xff10];

function foldCodePoint(cp) {
  for (const [start, count, base] of LETTER_BLOCKS) {
    if (cp >= start && cp < start + count) {
      return String.fromCharCode(base.charCodeAt(0) + (cp - start));
    }
  }
  for (const start of DIGIT_BLOCKS) {
    if (cp >= start && cp < start + 10) return String(cp - start);
  }
  return "";
}

// Fold styled letters but keep ASCII punctuation so SELL_ / MSG ME can be cut off.
function fold(raw) {
  const text = String(raw || "")
    .replace(/\p{Cf}/gu, "")
    .replace(/\p{Extended_Pictographic}/gu, " ");
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp < 128) out += ch;
    else {
      const folded = foldCodePoint(cp);
      out += folded || " ";
    }
  }
  return out;
}

// The tier table ends where the bot command starts.
function cutTail(text) {
  return text.split(/\b(?:SELL_|BUY_|MSG\s+ME|\(\s*MSG)\b/i)[0];
}

function clean(text) {
  return text
    .replace(/[-–—]/g, " ")
    .toUpperCase()
    .replace(/[^A-Z0-9/.'+]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalize(raw) {
  return clean(cutTail(fold(raw)));
}

module.exports = { normalize, fold, cutTail, clean };
