/**
 * Trip intent: what the user literally asked for, read once from free text and
 * enforced downstream (prompt, schema floors, validation, date repair).
 *
 * Before this module, "how many days" was a handful of regexes that only knew
 * "N days" / "a week" / "weekend". "ten days", "10 nights", "2 weeks", "a
 * fortnight", "Dec 23-30" and "for the holidays" all returned null, so every
 * downstream default (3 days, the model's own guess, 8-item floors) took over.
 *
 * A specific holiday (Christmas, Thanksgiving, New Year's, winter break) still
 * becomes an assumed date window. Generic "the holidays" does not: that, a plan
 * with no destination, and a day count that disagrees with explicit dates are
 * questions for the app, not guesses. A no-destination ask that already carries
 * a preference ("somewhere warm") is not a question — the caller returns ideas.
 *
 * Pure functions, no I/O. All dates are UTC calendar days (YYYY-MM-DD).
 */

import { isTravelItem, isPlaceholderStay } from "./createTripPipeline.js";

const NUMBER_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
};
const NUM = `(\\d{1,2}|${Object.keys(NUMBER_WORDS).join("|")})`;
const MAX_DAYS = 30;

const MONTHS = {
  january: 0, jan: 0, february: 1, feb: 1, march: 2, mar: 2, april: 3, apr: 3,
  may: 4, june: 5, jun: 5, july: 6, jul: 6, august: 7, aug: 7,
  september: 8, sep: 8, sept: 8, october: 9, oct: 9, november: 10, nov: 10,
  december: 11, dec: 11,
};

function toNumber(token) {
  const t = String(token || "").toLowerCase();
  if (/^\d+$/.test(t)) return parseInt(t, 10);
  return NUMBER_WORDS[t] ?? null;
}

function clampDays(n) {
  return Number.isInteger(n) && n >= 1 && n <= MAX_DAYS ? n : null;
}

const DAY_MS = 86400000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const todayMs = (ref) => Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate());

/**
 * Trip length in days from free text, or null.
 * Returns { days, source } where source says which phrase won.
 */
/**
 * "1 day in A, 1 day in B, 1 day in C" is the sum of those stays.
 * A single "N days in Place" is left to the ordinary duration parser.
 */
function perCityDayCount(text) {
  const re = new RegExp(`\\b(${NUM}|a|an)\\s*(?:days?|nights?)\\s+(?:in|at)\\s+\\p{L}`, "giu");
  const matches = [...String(text || "").matchAll(re)];
  if (matches.length < 2) return null;
  let sum = 0;
  for (const match of matches) {
    const token = String(match[1] || "").toLowerCase();
    const n = token === "a" || token === "an" ? 1 : toNumber(token);
    if (!n) return null;
    sum += n;
  }
  return clampDays(sum);
}

export function inferDays(text) {
  const raw = String(text || "");
  if (!raw) return { days: null, source: null };

  const perCity = perCityDayCount(raw);
  if (perCity) return { days: perCity, source: "per_city" };

  // "3-4 days" -> the upper bound (plan for the longer one).
  let m = raw.match(new RegExp(`\\b${NUM}\\s*(?:-|–|to)\\s*${NUM}\\s*-?\\s*days?\\b`, "i"));
  if (m) {
    const a = toNumber(m[1]);
    const b = toNumber(m[2]);
    const d = clampDays(Math.max(a ?? 0, b ?? 0));
    if (d) return { days: d, source: "digits" };
  }
  m = raw.match(new RegExp(`\\b${NUM}\\s*-?\\s*days?\\b`, "i"));
  if (m) {
    const d = clampDays(toNumber(m[1]));
    if (d) return { days: d, source: /\d/.test(m[1]) ? "digits" : "words" };
  }
  // "10 dys" is a typed "days", not a place and not a holiday.
  m = raw.match(new RegExp(`\\b${NUM}\\s*-?\\s*dys\\b`, "i"));
  if (m) {
    const d = clampDays(toNumber(m[1]));
    if (d) return { days: d, source: /\d/.test(m[1]) ? "digits" : "words" };
  }
  // N nights = N + 1 calendar days.
  m = raw.match(new RegExp(`\\b${NUM}\\s*-?\\s*nights?\\b`, "i"));
  if (m) {
    const n = toNumber(m[1]);
    const d = clampDays(n == null ? null : n + 1);
    if (d) return { days: d, source: "nights" };
  }
  if (/\bfortnight\b/i.test(raw)) return { days: 14, source: "weeks" };
  if (/\b(?:a\s+)?week\s+and\s+(?:a\s+)?half\b/i.test(raw)) return { days: 10, source: "weeks" };
  // "1 wk" / "2 wks" is the same duration as a week, not a place name.
  m = raw.match(new RegExp(`\\b${NUM}\\s*-?\\s*wks?\\b`, "i"));
  if (m) {
    const n = toNumber(m[1]);
    const d = clampDays(n == null ? null : n * 7);
    if (d) return { days: d, source: "weeks" };
  }
  m = raw.match(new RegExp(`\\b${NUM}\\s*-?\\s*weeks?\\b`, "i"));
  if (m) {
    const n = toNumber(m[1]);
    const d = clampDays(n == null ? null : n * 7);
    if (d) return { days: d, source: "weeks" };
  }
  if (/\b(?:a|one)\s+week\b|\bweek\s+(?:in|of|long)\b|\bweeklong\b/i.test(raw)) {
    return { days: 7, source: "weeks" };
  }
  if (/\bweekend\b/i.test(raw)) return { days: 3, source: "weekend" };
  if (/\bweek\b/i.test(raw)) return { days: 7, source: "weeks" };
  return { days: null, source: null };
}

function nthWeekdayOfMonth(year, monthIndex, weekday, n) {
  const first = new Date(Date.UTC(year, monthIndex, 1)).getUTCDay();
  const day = 1 + ((weekday - first + 7) % 7) + (n - 1) * 7;
  return Date.UTC(year, monthIndex, day);
}

/**
 * "Dec 23-30", "December 23 – 30": a range whose end has no month.
 * (Ranges with a month on both ends are handled by the proxy's existing parser.)
 */
export function extractShortMonthRange(text, referenceDate = new Date()) {
  const month = Object.keys(MONTHS).join("|");
  const m = String(text || "").match(
    new RegExp(`\\b(${month})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:-|–|—|to|through|thru|until)\\s*(\\d{1,2})(?:st|nd|rd|th)?\\b(?!\\s*(?:${month}))`, "i")
  );
  if (!m) return null;
  const mi = MONTHS[m[1].toLowerCase()];
  const d1 = parseInt(m[2], 10);
  const d2 = parseInt(m[3], 10);
  if (mi == null || d1 < 1 || d1 > 31 || d2 < d1 || d2 > 31) return null;
  const today = todayMs(referenceDate);
  let year = referenceDate.getUTCFullYear();
  let start = Date.UTC(year, mi, d1);
  let end = Date.UTC(year, mi, d2);
  if (end < today) {
    start = Date.UTC(year + 1, mi, d1);
    end = Date.UTC(year + 1, mi, d2);
  }
  return { startDate: iso(start), endDate: iso(end), source: "month_day_short" };
}

// Specific holidays are unambiguous. Generic "the holidays" is not: it could be
// Thanksgiving, Christmas, New Year's, or the stretch between them.
const SPECIFIC_HOLIDAY_RE = {
  christmasToNewYear: /\b(?:christmas|xmas)\s+(?:to|through|thru|until|-|–)\s+new\s*year'?s?\b/i,
  winterBreak: /\b(?:winter|christmas|xmas)\s+(?:break|vacation)\b/i,
  thanksgiving: /\bthanksgiving\b/i,
  christmas: /\b(?:christmas|xmas)\b(?!\s+market)/i,
  newYear: /\bnew\s*year'?s?\b|\bnye\b/i,
};
const AMBIGUOUS_HOLIDAY_RE = /\b(?:the\s+)?holidays\b|\bholiday\s+season\b|\bwinter\s+holidays\b/i;

/** A named holiday, or null. Generic "the holidays" is intentionally not a kind. */
export function detectHolidayKind(text) {
  const raw = String(text || "");
  if (SPECIFIC_HOLIDAY_RE.christmasToNewYear.test(raw)) return "christmasToNewYear";
  if (SPECIFIC_HOLIDAY_RE.winterBreak.test(raw)) return "holidays";
  if (SPECIFIC_HOLIDAY_RE.thanksgiving.test(raw)) return "thanksgiving";
  if (SPECIFIC_HOLIDAY_RE.christmas.test(raw)) return "christmas";
  if (SPECIFIC_HOLIDAY_RE.newYear.test(raw)) return "newYear";
  return null;
}

export function isAmbiguousHoliday(text) {
  return AMBIGUOUS_HOLIDAY_RE.test(String(text || "")) && !detectHolidayKind(text);
}

const HOLIDAY_ANSWER_KIND = {
  thanksgiving: "thanksgiving",
  christmas: "christmas",
  new_year: "newYear",
  newyear: "newYear",
  christmas_new_year: "christmasToNewYear",
  christmas_to_new_year: "christmasToNewYear",
  late_december: "holidays",
  winter_break: "holidays",
};

function oneLine(value, max = 80) {
  const s = String(value ?? "").replace(/[\r\n]+/g, " ").trim();
  return s ? s.slice(0, max) : "";
}

/** Map a clarificationAnswers.holiday value onto a window kind or a custom label. */
export function interpretHolidayAnswer(value) {
  const raw = oneLine(value, 80);
  if (!raw) return null;
  const key = raw.toLowerCase().replace(/['’]/g, "").replace(/[\s-]+/g, "_");
  if (HOLIDAY_ANSWER_KIND[key]) return { kind: HOLIDAY_ANSWER_KIND[key] };
  const lower = raw.toLowerCase();
  if (/\bthanksgiving\b/.test(lower)) return { kind: "thanksgiving" };
  if (/\b(?:christmas|xmas)\b/.test(lower) && /\bnew\s*year/.test(lower)) return { kind: "christmasToNewYear" };
  if (/\b(?:christmas|xmas)\b/.test(lower)) return { kind: "christmas" };
  if (/\bnew\s*year/.test(lower) || /\bnye\b/.test(lower)) return { kind: "newYear" };
  if (/\blate\s+december\b/.test(lower) || /\bwinter\s+break\b/.test(lower)) return { kind: "holidays" };
  return { custom: raw };
}

/**
 * clarificationAnswers from the app: { holiday, destination, length }.
 * Unknown shapes are ignored. length is only "use_length" | "use_dates".
 */
export function readClarificationAnswers(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const holiday = oneLine(raw.holiday, 80);
  const destination = oneLine(raw.destination, 80);
  const length = raw.length === "use_length" || raw.length === "use_dates" ? raw.length : null;
  if (!holiday && !destination && !length) return null;
  return { holiday: holiday || null, destination: destination || null, length };
}

/**
 * A holiday phrase -> a dated window relative to `referenceDate`.
 * Always flagged datesAssumed: the user named a holiday, not dates.
 * `days` (optional) is the length the user asked for; otherwise a default.
 * `forcedKind` is set when the user answered a clarification question.
 * Generic "the holidays" returns null unless forcedKind is passed.
 */
export function resolveHolidayWindow(text, days, referenceDate = new Date(), forcedKind = null) {
  const kind = forcedKind || detectHolidayKind(text);
  if (!kind) return null;

  const today = todayMs(referenceDate);
  const year0 = referenceDate.getUTCFullYear();

  const build = (year) => {
    switch (kind) {
      case "christmasToNewYear": {
        const start = Date.UTC(year, 11, 25);
        const n = days ?? 8;
        return { start, n, label: "Christmas to New Year's" };
      }
      case "holidays": {
        // Late December: starts Dec 22 so a 10-day trip ends Dec 31.
        // Used for "winter break" and for an explicit Late December answer.
        const n = days ?? 7;
        return { start: Date.UTC(year, 11, 22), n, label: "Late December" };
      }
      case "christmas": {
        const n = days ?? 5;
        return { start: Date.UTC(year, 11, 25) - Math.floor((n - 1) / 2) * DAY_MS, n, label: "Christmas" };
      }
      case "newYear": {
        const n = days ?? 3;
        // New Year's weekend: Dec 31 – Jan 2 for 3 days.
        return { start: Date.UTC(year + 1, 0, 1) - Math.floor(n / 2) * DAY_MS, n, label: "New Year's" };
      }
      default: {
        // Thanksgiving: 4th Thursday of November; 5 days = Wed–Sun.
        const thu = nthWeekdayOfMonth(year, 10, 4, 4);
        const n = days ?? 5;
        return { start: thu - (n <= 5 ? 1 : 3) * DAY_MS, n, label: "Thanksgiving" };
      }
    }
  };

  let w = build(year0);
  // New Year's built from year0 means Jan 1 of year0+1; if that already passed
  // (e.g. asked in January), the window of the previous Dec/Jan may still run.
  for (let i = 0; i < 3 && w.start + (w.n - 1) * DAY_MS < today; i++) {
    w = build(year0 + i + 1);
  }
  let start = w.start;
  // Already mid-window: start tomorrow rather than in the past.
  if (start < today) start = today + DAY_MS;
  const end = start + (w.n - 1) * DAY_MS;
  return {
    startDate: iso(start),
    endDate: iso(end),
    days: w.n,
    holiday: w.label,
    source: "holiday",
  };
}

export function inferPace(text) {
  const raw = String(text || "");
  if (/\b(?:relaxed|slow|chill|easy|laid[-\s]?back|leisurely|unhurried|not\s+too\s+packed|toddler|baby|newborn|stroller)\b/i.test(raw)) return "relaxed";
  if (/\b(?:packed|action[-\s]packed|busy|fast[-\s]paced|see\s+everything|as\s+much\s+as\s+(?:we|i)\s+can|jam[-\s]packed)\b/i.test(raw)) return "packed";
  return "balanced";
}

export function inferTravelers(text) {
  const raw = String(text || "");
  if (/\b(?:with|and)\s+(?:a\s+|my\s+|our\s+)?(?:toddler|kids?|children|baby|son|daughter|family)\b|\bfamily\s+(?:trip|vacation)\b/i.test(raw)) return "family with children";
  if (/\bhoneymoon\b|\bcouples?\b|\bromantic\b|\bwith\s+(?:my\s+)?(?:wife|husband|partner|girlfriend|boyfriend)\b/i.test(raw)) return "couple";
  if (/\bsolo\b|\bby\s+myself\b/i.test(raw)) return "solo";
  if (/\bwith\s+(?:my\s+|some\s+)?friends\b|\bgroup\b/i.test(raw)) return "friends";
  return null;
}

const INTEREST_WORDS = [
  "food", "wine", "coffee", "museums", "art", "history", "hiking", "skiing", "beach",
  "nightlife", "shopping", "architecture", "markets", "nature", "photography", "music",
];
export function inferInterests(text) {
  const raw = String(text || "").toLowerCase();
  return INTEREST_WORDS.filter((w) => new RegExp(`\\b${w}\\b|\\b${w.replace(/s$/, "")}s?\\b`).test(raw));
}

const NOT_A_PLACE = new Set([
  "a", "an", "the", "my", "our", "me", "we", "i", "you", "this", "next", "early", "late", "mid",
  "spring", "summer", "fall", "autumn", "winter",
  "january", "february", "march", "april", "may", "june", "july", "august",
  "september", "october", "november", "december",
  "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
  "holiday", "holidays", "christmas", "xmas", "thanksgiving", "weekend", "week", "weeks",
  "day", "days", "night", "nights", "somewhere", "warm", "cold", "for", "and", "with",
  "over", "from", "food", "skiing", "slow", "pace", "relaxed", "packed", "go", "in", "to",
  "around", "year", "years",
]);

// Trip boilerplate and generic geo words. A leftover token is a place signal.
// This is not a list of destinations: anything not in this set can be one.
const PLACE_STOP = new Set([
  ...NOT_A_PLACE,
  ...Object.keys(NUMBER_WORDS),
  "want", "wants", "like", "likes", "love", "please", "plan", "planning", "planned",
  "help", "make", "need", "needs", "would", "could", "should", "can", "get", "take",
  "going", "visit", "visiting", "travel", "traveling", "travelling", "backpack", "backpacking",
  "family", "kids", "children", "toddler", "baby", "solo", "friends", "group", "couple",
  "vacation", "getaway", "itinerary", "schedule", "honeymoon",
  "tour", "tours", "national", "park", "parks", "city", "cities", "country", "countries",
  "town", "towns", "village", "villages", "region", "regions", "area", "areas",
  "coast", "coasts", "capital", "capitals", "downtown", "center", "centre",
  "beach", "beaches", "island", "islands", "mountain", "mountains",
  "hot", "tropical", "sunny", "ski", "skiing", "snow", "snowy", "alpine",
  "peaceful", "secluded", "quiet",
  "road", "trip", "trips", "fortnight",
  "long", "short", "full", "first", "last", "whole", "free", "all", "some", "any", "half", "dys",
  "good", "best", "cool", "top", "new", "old", "great", "nice", "little", "big", "few",
  "about", "near", "nearby", "here", "there", "home", "back", "off", "out", "up", "on",
  "at", "of", "by", "into", "via", "then", "plus", "including", "only", "just", "also",
  "very", "really", "where", "should", "which", "what", "when", "how", "why", "who",
  "drive", "driving", "fly", "flying", "flight", "flights", "train", "bus", "ferry",
  "hotel", "hotels", "dinner", "lunch", "breakfast", "brunch",
  "evening", "evenings", "nightlife", "business", "hours", "work",
  "after", "before", "stay", "staying", "sleep", "sleeping",
  "am", "pm", "st", "ideas", "options", "recommend", "recommendation",
  "place", "places", "destination", "destinations", "spot", "spots",
]);

// A closed set of continents. A country is not in this set. "north" and "south"
// only count as a continent when the phrase is "north america" or "south america".
const CONTINENT_WORDS = new Set([
  "africa", "antarctica", "antarctic", "asia", "europe", "oceania",
  "african", "asian", "european", "oceanian",
  "north", "south", "america",
]);
const CONTINENT_PHRASE = /\b(?:north\s+america|south\s+america|africa|antarctica|antarctic|asia|europe|oceania|african|asian|european|oceanian)\b/i;

function cleanPlace(raw) {
  const words = String(raw || "").replace(/[,.;:!?].*$/, "").split(/\s+/);
  const kept = [];
  for (const word of words) {
    const bare = word.replace(/^[^A-Za-z]+|[^A-Za-z.'-]+$/g, "");
    if (!bare) break;
    if (NOT_A_PLACE.has(bare.toLowerCase())) break;
    kept.push(bare);
    if (kept.length === 3) break;
  }
  return kept.length ? kept.join(" ") : null;
}

/**
 * A city or region named in the ask ("in Lisbon", "to Los Angeles",
 * "10 days Rome Dec 22-31"). Seasons, months, and "somewhere warm" are not places.
 */
export function inferDestination(text) {
  const raw = String(text || "");
  const monthAlt = Object.keys(MONTHS).join("|");
  const patterns = [
    /\b(?:trip|vacation|getaway|honeymoon)\s+(?:to|in|across)\s+([A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*){0,2})/i,
    /\b(?:in|to|around|across|through)\s+([A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*){0,2})/i,
    new RegExp(
      `\\b(?:days?|nights?|weeks?)\\s+([A-Za-z][A-Za-z.'-]*)\\s+(?:from\\s+)?(?:${monthAlt})\\b`,
      "i"
    ),
  ];
  for (const re of patterns) {
    const m = raw.match(re);
    if (!m) continue;
    const place = cleanPlace(m[1]);
    if (place) return place;
  }
  return null;
}

function destinationFromAnswer(value) {
  const stripped = oneLine(value, 80).replace(/^(?:the|a|an)\s+/i, "");
  if (!stripped) return null;
  return cleanPlace(stripped);
}

/** Place from the user's words, then a clarification answer, then client trip context. */
export function resolvedDestination(text, answers = null, contextDestination = "") {
  return (
    inferDestination(text) ||
    destinationFromAnswer(answers?.destination) ||
    cleanPlace(String(contextDestination || "")) ||
    null
  );
}

/** Tokens that could be a place, after dates, counts, and trip boilerplate are gone. */
export function placeTokens(text) {
  const stripped = String(text || "")
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ")
    .replace(/\b\d{1,2}[/.]\d{1,2}(?:[/.]\d{2,4})?\b/g, " ")
    .replace(/\d+/g, " ");
  const tokens = stripped.match(/\p{L}[\p{L}'’-]*/gu) || [];
  return tokens
    .map((token) => token.toLowerCase().replace(/^['’-]+|['’-]+$/g, ""))
    .filter((token) => token.length >= 2 && !PLACE_STOP.has(token));
}

const KEYBOARD_ROWS = ["qwertyuiop", "asdfghjkl", "zxcvbnm"];

/** Latin token that is keyboard mash or has no vowel. Real place names are not. */
export function isGibberishToken(token) {
  const t = String(token || "").toLowerCase();
  if (!/^[a-z]+$/.test(t)) return false;
  if (t.length >= 3 && /^(.)\1+$/.test(t)) return true;
  if (t.length >= 4 && !/[aeiouy]/.test(t)) return true;
  if (t.length >= 4 && KEYBOARD_ROWS.some((row) => row.includes(t))) return true;
  return false;
}

/**
 * True when the ask names a specific place, in any script. A continent alone,
 * a climate word, "the holidays", or keyboard mash is not a place. The regex
 * destination is only a hint; this is the signal that decides whether "where?" is fair.
 */
export function textNamesAPlace(text) {
  return placeTokens(text).some((token) => !CONTINENT_WORDS.has(token) && !isGibberishToken(token));
}

/**
 * Nothing in the ask is language: symbols only, or every leftover token is mash.
 * A real sentence that simply names no place is not unparseable.
 */
export function isUnparseableAsk(text) {
  const raw = String(text || "").trim();
  if (!raw) return true;
  const words = raw.match(/\p{L}{2,}/gu) || [];
  if (!words.length) return true;
  const meaningful = words
    .map((word) => word.toLowerCase())
    .filter((word) => !PLACE_STOP.has(word) && !CONTINENT_WORDS.has(word));
  if (!meaningful.length) return false;
  return meaningful.every((word) => isGibberishToken(word));
}

/**
 * "Best places for a beach week in June" asks where to go. A month or a
 * duration does not turn that into one city's itinerary. "Plan my trip to X"
 * is not this, and neither is "best food in a named city".
 */
const PLACE_DISCOVERY_RE =
  /\b(?:best|top|good|great|ideal|favorite|favourite)\s+(?:places?|destinations?|cities|towns?|spots?|countries|regions|getaways)\s+(?:for|in|to\s+(?:go|visit|travel|spend))\b|\bwhere\s+(?:should|can|do)\s+(?:i|we)\s+go\b|\bwhere\s+to\s+go\b|\bplaces?\s+for\s+(?:a|an|my|our|the\s+)?(?:[\p{L}'’-]+\s+){0,4}?(?:trip|vacation|holiday|getaway|week|weekend)\b/iu;

export function isPlaceDiscoveryAsk(text) {
  return PLACE_DISCOVERY_RE.test(String(text || ""));
}

/** A duration at continent scale is a set of places, not one city's itinerary. */
export function continentOnlyAsk(text) {
  const raw = String(text || "");
  if (!CONTINENT_PHRASE.test(raw)) return false;
  return placeTokens(raw).every((token) => CONTINENT_WORDS.has(token));
}

function monthDayPair(monthToken, dayToken) {
  const x = parseInt(monthToken, 10);
  const y = parseInt(dayToken, 10);
  let month;
  let day;
  if (x > 12 && y >= 1 && y <= 12) {
    day = x;
    month = y - 1;
  } else if (y > 12 && x >= 1 && x <= 12) {
    month = x - 1;
    day = y;
  } else if (x >= 1 && x <= 12 && y >= 1 && y <= 31) {
    month = x - 1;
    day = y;
  } else {
    return null;
  }
  if (day < 1 || day > 31) return null;
  return { month, day };
}

/**
 * "6/1-6/8" or "12.20-12.27". When both numbers are <= 12 the first is the
 * month. A first number above 12 is day/month. ISO dates use hyphens and are
 * not matched here.
 */
export function extractNumericDateRange(text, referenceDate = new Date()) {
  const m = String(text || "").match(
    /\b(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2,4}))?\s*(?:to|through|thru|until|-|–|—)\s*(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2,4}))?\b/
  );
  if (!m) return null;
  const left = monthDayPair(m[1], m[2]);
  const right = monthDayPair(m[4], m[5]);
  if (!left || !right) return null;
  const yearOf = (token, fallback) => {
    if (!token) return fallback;
    const n = parseInt(token, 10);
    return n < 100 ? 2000 + n : n;
  };
  const ref = referenceDate instanceof Date ? referenceDate : new Date(referenceDate);
  let startYear = yearOf(m[3], ref.getUTCFullYear());
  let endYear = yearOf(m[6], m[3] ? startYear : ref.getUTCFullYear());
  if (!m[6] && (right.month < left.month || (right.month === left.month && right.day < left.day))) {
    endYear = startYear + 1;
  }
  let start = Date.UTC(startYear, left.month, left.day);
  let end = Date.UTC(endYear, right.month, right.day);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  if (end < todayMs(ref)) {
    start = Date.UTC(startYear + 1, left.month, left.day);
    end = Date.UTC(endYear + 1, right.month, right.day);
  }
  const span = Math.round((end - start) / DAY_MS) + 1;
  if (span < 1 || span > MAX_DAYS) return null;
  return { startDate: iso(start), endDate: iso(end), source: "numeric" };
}

/** "2026-08-01 to 2026-08-08". A range that has already ended rolls forward one year. */
export function extractIsoDateRange(text, referenceDate = new Date()) {
  const m = String(text || "").match(
    /\b(\d{4}-\d{2}-\d{2})\s*(?:to|through|thru|until|-|–|—)\s*(\d{4}-\d{2}-\d{2})\b/
  );
  if (!m || m[2] < m[1]) return null;
  let start = Date.parse(`${m[1]}T00:00:00.000Z`);
  let end = Date.parse(`${m[2]}T00:00:00.000Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  const ref = referenceDate instanceof Date ? referenceDate : new Date(referenceDate);
  if (end < todayMs(ref)) {
    const startDate = new Date(start);
    const endDate = new Date(end);
    start = Date.UTC(startDate.getUTCFullYear() + 1, startDate.getUTCMonth(), startDate.getUTCDate());
    end = Date.UTC(endDate.getUTCFullYear() + 1, endDate.getUTCMonth(), endDate.getUTCDate());
  }
  return { startDate: iso(start), endDate: iso(end), source: "iso" };
}

const MONTH_WORD = Object.keys(MONTHS).join("|");

/**
 * "the 28th of March until April 2": a day-of-month on one side and a month
 * on the other. Same-month "March 28-30" stays in extractShortMonthRange.
 * Both ends are kept, including when the end is in the next month.
 */
export function extractSpelledDateRange(text, referenceDate = new Date()) {
  const raw = String(text || "");
  const month = MONTH_WORD;
  const ord = "(\\d{1,2})(?:st|nd|rd|th)?";
  const sep = "(?:to|through|thru|until|-|–|—)";
  const m = raw.match(
    new RegExp(
      `(?:from\\s+)?(?:the\\s+)?${ord}\\s+of\\s+(${month})\\.?\\s*${sep}\\s*(?:the\\s+)?(?:(${month})\\.?\\s+${ord}|${ord}\\s+of\\s+(${month}))`,
      "i"
    )
  );
  if (!m) return null;
  const startDay = parseInt(m[1], 10);
  const startMonth = MONTHS[String(m[2] || "").toLowerCase()];
  const endMonthName = m[3] || m[6];
  const endDayToken = m[3] ? m[4] : m[5];
  const endMonth = MONTHS[String(endMonthName || "").toLowerCase()];
  const endDay = parseInt(endDayToken, 10);
  if (startMonth == null || endMonth == null || startDay < 1 || startDay > 31 || endDay < 1 || endDay > 31) return null;
  const ref = referenceDate instanceof Date ? referenceDate : new Date(referenceDate);
  const valid = (year, monthIndex, day) => {
    const dt = new Date(Date.UTC(year, monthIndex, day));
    return dt.getUTCMonth() === monthIndex && dt.getUTCDate() === day;
  };
  let startYear = ref.getUTCFullYear();
  let endYear = endMonth < startMonth || (endMonth === startMonth && endDay < startDay) ? startYear + 1 : startYear;
  if (!valid(startYear, startMonth, startDay) || !valid(endYear, endMonth, endDay)) return null;
  let start = Date.UTC(startYear, startMonth, startDay);
  let end = Date.UTC(endYear, endMonth, endDay);
  if (end < todayMs(ref)) {
    startYear += 1;
    endYear += 1;
    if (!valid(startYear, startMonth, startDay) || !valid(endYear, endMonth, endDay)) return null;
    start = Date.UTC(startYear, startMonth, startDay);
    end = Date.UTC(endYear, endMonth, endDay);
  }
  const span = Math.round((end - start) / DAY_MS) + 1;
  if (span < 1 || span > MAX_DAYS) return null;
  return { startDate: iso(start), endDate: iso(end), source: "month_day" };
}

// A holiday name the calendar formulas do not compute. Not a leftover token
// from the ask: an activity, a fraction, or a piece of a place name is not here.
const NAMED_HOLIDAY_RE = /\b(?:diwali|deepavali|hanukkah|chanukah|ramadan|eid|passover|pesach|holi|songkran|carnival|oktoberfest|halloween|easter|nowruz|vesak|purim|sukkot|lunar\s+new\s+year)\b/i;
const SEASON_BREAK_RE = /\b((?:spring|summer|winter|fall|autumn)\s+break)\b/i;

/** True when a parser, not a leftover token, named this holiday. */
export function isRecordedHoliday(name) {
  const raw = String(name || "").trim();
  if (!raw) return false;
  if (SEASON_BREAK_RE.test(raw) || NAMED_HOLIDAY_RE.test(raw)) return true;
  if (/\b(?:festival|fest|eve)\b/i.test(raw)) return true;
  if (new RegExp(`\\b(?:${MONTH_WORD})\\b`, "i").test(raw) && /\d/.test(raw)) return true;
  if (/\b(?:christmas|xmas|thanksgiving|new\s*year|easter|late\s+december|good\s+friday|palm\s+sunday|mardi\s+gras|pentecost)\b/i.test(raw)) return true;
  return false;
}

/**
 * A holiday a parser positively recognizes (a season break, a named feast,
 * a festival, or a month and day). Null when the ask already has dates, or
 * when it is the generic "the holidays" question. Leftover tokens are not
 * holidays: "half" in a duration, an activity, a typo, or part of a place.
 */
export function needsHolidayDates(text) {
  const raw = String(text || "");
  if (!raw || detectHolidayKind(raw) || isAmbiguousHoliday(raw)) return null;
  if (
    extractShortMonthRange(raw) ||
    extractSpelledDateRange(raw) ||
    extractNumericDateRange(raw) ||
    /\b\d{4}-\d{2}-\d{2}\b/.test(raw)
  ) {
    return null;
  }
  const season = raw.match(SEASON_BREAK_RE);
  if (season) return season[1];
  const named = raw.match(NAMED_HOLIDAY_RE);
  if (named) return named[0];
  const fest = raw.match(
    /\b([\p{L}][\p{L}'’-]{2,}(?:\s+[\p{L}][\p{L}'’-]{2,})?)\s+(?:festival|fest|eve)\b/iu
  );
  if (fest && !PLACE_STOP.has(fest[1].toLowerCase())) return fest[0];
  const monthDay = raw.match(
    new RegExp(
      `\\b((?:${MONTH_WORD})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?|\\d{1,2}(?:st|nd|rd|th)?\\s+of\\s+(?:${MONTH_WORD}))\\b`,
      "i"
    )
  );
  if (monthDay) return monthDay[1];
  return null;
}

/**
 * Places the user listed as the route ("through A, B, and C", "A then B").
 * One place is just the destination. A single "and" inside a duration
 * ("a week and a half") is not a route.
 */
export function requestedRoutePlaces(text) {
  const raw = String(text || "");
  const found = [];
  const seen = new Set();
  const add = (token) => {
    const place = cleanPlace(token);
    if (!place) return;
    const key = place.toLowerCase();
    if (PLACE_STOP.has(key) || CONTINENT_WORDS.has(key) || isGibberishToken(key) || seen.has(key)) return;
    if (isRecordedHoliday(key)) return;
    seen.add(key);
    found.push(place);
  };
  const listRe = /\b(?:in|through|across|visiting)\s+((?:[\p{L}][\p{L}'’.-]*\s*){1,3}(?:(?:,|then|\band\b|&)\s*(?:[\p{L}][\p{L}'’.-]*\s*){1,3})+)/giu;
  let match;
  while ((match = listRe.exec(raw))) {
    for (const part of match[1].split(/\s*(?:,|&|\band\b|then)\s*/i)) add(part);
  }
  const thenRe = /\b([\p{L}][\p{L}'’-]*)\s+then\s+([\p{L}][\p{L}'’-]*)\b/giu;
  while ((match = thenRe.exec(raw))) {
    add(match[1]);
    add(match[2]);
  }
  return found.length >= 2 ? found : [];
}

/** Island hopping keeps a one-night base. A city name is not required. */
export function asksForIslandHop(text) {
  return /\b(?:island[-\s]?hop(?:ping)?|atolls?|by\s+ferry|ferry\s+between)\b/i.test(String(text || ""));
}

function acceptPlace(token) {
  const place = cleanPlace(token);
  if (!place) return null;
  const key = place.toLowerCase();
  if (PLACE_STOP.has(key) || CONTINENT_WORDS.has(key) || isGibberishToken(key)) return null;
  if (isRecordedHoliday(key)) return null;
  return place;
}

/**
 * Cities the user scheduled themselves.
 * "1 day in A, 1 day in B, 1 day in C" is one night each (perDay).
 * "A, B 1 wk" splits that week across the named cities.
 * A normal "through A, B, and C" route is not this: it has no per-city count.
 */
export function explicitCityStays(text) {
  const raw = String(text || "");
  const perRe = new RegExp(
    `\\b(\\d{1,2}|${Object.keys(NUMBER_WORDS).join("|")}|a|an)\\s*(?:days?|nights?)\\s+(?:in|at)\\s+([\\p{L}][\\p{L}'’.-]*(?:\\s+[\\p{L}][\\p{L}'’.-]*){0,2})`,
    "giu"
  );
  const per = [];
  let match;
  while ((match = perRe.exec(raw))) {
    const token = String(match[1] || "").toLowerCase();
    const nights = token === "a" || token === "an" ? 1 : toNumber(token);
    const city = acceptPlace(match[2]);
    if (!nights || !city) continue;
    per.push({ city, nights });
  }
  if (per.length >= 2) {
    return { stays: per, perDay: per.every((stay) => stay.nights === 1) };
  }
  const list = raw.match(
    /\b([\p{L}][\p{L}'’.-]*(?:\s*,\s*(?:and\s+)?[\p{L}][\p{L}'’.-]*)+)\s+(?:for\s+)?(?:(\d+|a|an|one)\s+)?(?:wk|wks|weeks?)\b/iu
  );
  if (!list) return null;
  const places = list[1]
    .split(/\s*,\s*(?:and\s+)?|\s+and\s+/i)
    .map((part) => acceptPlace(part))
    .filter(Boolean);
  if (places.length < 2) return null;
  const countToken = String(list[2] || "a").toLowerCase();
  const weeks = countToken === "a" || countToken === "an" || countToken === "one" ? 1 : toNumber(countToken);
  const days = clampDays((weeks || 1) * 7);
  if (!days) return null;
  const base = Math.floor(days / places.length);
  let extra = days % places.length;
  const stays = places.map((city) => {
    const nights = base + (extra > 0 ? 1 : 0);
    if (extra > 0) extra -= 1;
    return { city, nights: Math.max(1, nights) };
  });
  return { stays, perDay: stays.every((stay) => stay.nights === 1) };
}

/** The ask itself names a way of traveling. Empty when it does not. */
export function asksForRoadTrip(text) {
  return /\b(?:road\s*trips?|self[-\s]?driv(?:e|ing)|rental\s+car|driving\s+tour)\b/i.test(String(text || ""));
}

export function modeFromAsk(text) {
  const raw = String(text || "");
  if (asksForRoadTrip(raw) || /\b(?:by\s+car|drive\s+between|drive\s+from)\b/i.test(raw)) return "drive";
  if (/\b(?:by\s+train|train\s+between|rail\s+trip|by\s+rail)\b/i.test(raw)) return "train";
  if (/\b(?:fly|flying|by\s+plane|by\s+air|flights?\s+between)\b/i.test(raw)) return "flight";
  if (/\b(?:by\s+ferry|ferry\s+between|island[-\s]?hop)\b/i.test(raw)) return "ferry";
  if (/\b(?:by\s+bus|by\s+coach|bus\s+between|coach\s+between)\b/i.test(raw)) return "bus";
  return "";
}

/**
 * When the day may be scheduled. "any" means a normal morning-to-night day.
 * nightlife can combine with a window. A day the traveler does not have
 * (meetings, after work, evenings only) is an evenings window: nothing before
 * 17:00 except a meal they actually asked for.
 */
const EVENING_WINDOW_RE = new RegExp(
  [
    "evenings?\\s+only",
    "only\\s+(?:the\\s+|in\\s+the\\s+)?evenings?",
    "nights?\\s+only",
    "after\\s+dark",
    "after\\s+work",
    "after\\s+(?:5|five)\\s*(?:pm|p\\.m\\.)?",
    "after\\s+17(?::00)?",
    "free\\s+(?:only\\s+)?(?:in\\s+the\\s+)?evenings?",
    "only\\s+(?:free|available)\\s+(?:in\\s+the\\s+)?(?:evenings?|at\\s+night|after\\s+work)",
    "evenings?\\s+(?:are|is)\\s+(?:free|open|available)",
    "(?:meetings?|conference|working|work|office)\\b[^.]{0,50}\\b(?:all\\s+day|during\\s+the\\s+day|in\\s+the\\s+daytime)",
    "(?:all\\s+day|during\\s+the\\s+day|daytime)\\b[^.]{0,40}\\b(?:meetings?|conference|working|in\\s+meetings)",
    "(?:busy|booked|tied\\s+up)\\s+(?:all\\s+day|during\\s+the\\s+day|in\\s+the\\s+daytime)",
    "outside\\s+(?:of\\s+)?(?:normal\\s+)?business\\s+hours",
    "business\\s+(?:trip|travel|meetings?)\\b[^.]{0,80}\\b(?:evenings?|after\\s+work|at\\s+night)",
  ].join("|"),
  "i"
);

export function inferScheduleConstraints(text) {
  const raw = String(text || "");
  let window = "any";
  if (EVENING_WINDOW_RE.test(raw)) window = "evenings";
  else if (/\b(?:business\s+hours|9\s*(?:to|-|–)\s*5|daytime\s+only|during\s+(?:the\s+)?(?:work|business)\s+day)\b/i.test(raw)) {
    window = "daytime";
  }
  const wantsNight = /\b(?:nightlife|night\s*life|night\s*clubs?|a\s+night\s+out)\b/i.test(raw);
  const rejectsNight =
    /\b(?:no|without|skip|avoid|zero)\s+(?:the\s+|any\s+)?(?:nightlife|night\s*life|bars?|clubs?|night\s*clubs?)\b/i.test(raw) ||
    /\b(?:nightlife|bars?|clubs?)\s*-?\s*free\b/i.test(raw) ||
    (/\bquiet\b/i.test(raw) && !wantsNight);
  return {
    window,
    nightlife: wantsNight && !rejectsNight,
    noNightlife: Boolean(rejectsNight),
    allowLunch: /\blunch\b/i.test(raw),
    allowBreakfast: /\b(?:breakfast|brunch|coffee)\b/i.test(raw),
  };
}

const HOLIDAY_QUESTION_OPTIONS = [
  { label: "Thanksgiving", value: "thanksgiving" },
  { label: "Christmas", value: "christmas" },
  { label: "New Year's", value: "new_year" },
  { label: "Christmas through New Year's", value: "christmas_new_year" },
  { label: "Late December", value: "late_december" },
];

/** Choices for "where?" when the ask named neither a place nor a preference. */
const DESTINATION_QUESTION_OPTIONS = [
  { label: "Somewhere warm", value: "somewhere warm" },
  { label: "Mountains or snow", value: "somewhere cold" },
  { label: "Somewhere quiet", value: "somewhere quiet" },
];

/**
 * Climate or setting words that tell us what kind of place to suggest when no
 * city was named. "Somewhere warm" is a preference, not a missing field.
 */
const PREFERENCE_CUES = [
  ["warm", /\b(?:somewhere\s+warm|warm|hot|tropical|sunny|beach(?:es)?|island(?:s)?)\b/i],
  ["cold", /\b(?:somewhere\s+cold|cold|cool\s+weather|ski(?:ing)?|snowy?|mountains?|alpine)\b/i],
  ["quiet", /\b(?:somewhere\s+quiet|peaceful|secluded)\b/i],
];

export function inferPreferenceCues(text) {
  const raw = String(text || "");
  return PREFERENCE_CUES.filter(([, re]) => re.test(raw)).map(([cue]) => cue);
}

/**
 * No named place, but the ask already says what kind of place (warm, ski, …).
 * That is a destination-ideas request. Guessing one city, or asking "where?"
 * with the cue dropped, both miss it.
 */
export function openDestinationIdeas({ text, answers = null, contextDestination = "" }) {
  const named = resolvedDestination(text, answers, contextDestination);
  const cues = [...new Set([
    ...inferPreferenceCues(text),
    ...inferPreferenceCues(answers?.destination),
  ])];
  // A place the regex missed (another script, "X then Y", a park name) is still
  // a place. A preference cue must not turn that into a list of ideas.
  const mentioned = Boolean(named) || textNamesAPlace(text) || textNamesAPlace(answers?.destination);
  return { named, cues, open: !mentioned && cues.length > 0 };
}

/**
 * At most two questions that would materially change the plan.
 * Priority: destination, then a length/date conflict, then which holiday.
 * Minor gaps (pace, exact meal count) are not questions.
 * A preference cue ("somewhere warm") is not a destination question — the
 * caller returns ideas instead. Every question we do ask has options.
 */
export function buildClarification({ intent, destination, text = "" }) {
  const questions = [];
  const cues = inferPreferenceCues(text);
  // Ask "where?" only when nothing in the ask is a place. The model extracts
  // the name; a missed regex is not a reason to stop and ask.
  if (!destination && !textNamesAPlace(text) && cues.length === 0) {
    questions.push({
      id: "destination",
      prompt: "Where should this trip be?",
      options: DESTINATION_QUESTION_OPTIONS,
      allowsCustom: true,
    });
  }
  if (intent?.lengthConflict) {
    const c = intent.lengthConflict;
    questions.push({
      id: "length",
      prompt: `You asked for ${c.stated} days, but ${c.startDate} to ${c.endDate} is ${c.span} days. Which should I plan?`,
      options: [
        { label: `${c.stated} days`, value: "use_length" },
        { label: `All ${c.span} days`, value: "use_dates" },
      ],
      allowsCustom: false,
    });
  }
  if (intent?.holidayAmbiguous) {
    questions.push({
      id: "holiday",
      prompt: "Which holiday should I plan around?",
      options: HOLIDAY_QUESTION_OPTIONS,
      allowsCustom: true,
    });
  } else if (intent?.holidayUnsure && isRecordedHoliday(intent?.holiday)) {
    // The question must not repeat a raw fragment of the prompt as the holiday.
    questions.push({
      id: "holiday",
      prompt: "Which dates should I plan?",
      options: [{ label: "I will type the dates", value: "custom" }],
      allowsCustom: true,
    });
  }
  const rank = { destination: 0, length: 1, holiday: 2 };
  questions.sort((a, b) => rank[a.id] - rank[b.id]);
  // A question with no choices is a blank form. Drop it rather than send it.
  return questions.filter((q) => Array.isArray(q.options) && q.options.length > 0).slice(0, 2);
}

export function partialIntentView(intent, destination) {
  return {
    days: intent?.days ?? null,
    daysSource: intent?.daysSource ?? null,
    startDate: intent?.startDate ?? null,
    endDate: intent?.endDate ?? null,
    datesAssumed: Boolean(intent?.datesAssumed),
    holiday: intent?.holiday ?? null,
    holidayAmbiguous: Boolean(intent?.holidayAmbiguous),
    pace: intent?.pace ?? "balanced",
    travelers: intent?.travelers ?? null,
    interests: intent?.interests ?? [],
    destination: destination || null,
    lengthConflict: intent?.lengthConflict ?? null,
  };
}

/** One line appended to the model prompt after the user answers. */
export function clarificationPromptNote(answers) {
  if (!answers) return "";
  const bits = [];
  if (answers.destination) bits.push(`Destination: ${answers.destination}.`);
  if (answers.holiday) bits.push(`Holiday choice: ${answers.holiday}.`);
  if (answers.length === "use_length") bits.push("Use the stated day count, starting on the given start date.");
  if (answers.length === "use_dates") bits.push("Use the full date range.");
  return bits.length ? `\n${bits.join(" ")}` : "";
}

/** Anonymous Gregorian computus. Easter Sunday as UTC midnight. */
export function easterSundayMs(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return Date.UTC(year, month - 1, day);
}

// Offsets from Easter Sunday. These are formulas, not a list of destinations.
const MOVEABLE_FEASTS = [
  { re: /\bmardi\s*gras\b/i, offset: -47, label: "Mardi Gras" },
  { re: /\bash\s+wednesday\b/i, offset: -46, label: "Ash Wednesday" },
  { re: /\bpalm\s+sunday\b/i, offset: -7, label: "Palm Sunday" },
  { re: /\bgood\s+friday\b/i, offset: -2, label: "Good Friday" },
  { re: /\beaster\s+monday\b/i, offset: 1, label: "Easter Monday" },
  { re: /\bpentecost\b|\bwhitsunday\b|\bwhitsun\b/i, offset: 49, label: "Pentecost" },
  { re: /\beaster\b/i, offset: 0, label: "Easter" },
];

function windowFromCenter(centerMs, days, label, today) {
  const n = days && days >= 2 ? days : label === "Easter" ? 4 : 3;
  const before = Math.min(2, Math.max(0, n - 1));
  let start = centerMs - before * DAY_MS;
  if (start + (n - 1) * DAY_MS < today) return null;
  if (start < today) start = today + DAY_MS;
  return {
    startDate: iso(start),
    endDate: iso(start + (n - 1) * DAY_MS),
    days: n,
    holiday: label,
    source: "holiday",
  };
}

/**
 * A holiday with a formula (Easter via the computus, or a month and day written
 * in the ask). Null when the phrase has no formula. The model is not asked.
 */
export function resolveComputableHoliday(text, days, referenceDate = new Date()) {
  const raw = String(text || "");
  const ref = referenceDate instanceof Date ? referenceDate : new Date(referenceDate);
  const today = todayMs(ref);
  const year0 = ref.getUTCFullYear();
  const feast = MOVEABLE_FEASTS.find((entry) => entry.re.test(raw));
  if (feast) {
    for (let year = year0; year <= year0 + 2; year++) {
      const window = windowFromCenter(easterSundayMs(year) + feast.offset * DAY_MS, days, feast.label, today);
      if (window) return window;
    }
    return null;
  }
  if (extractShortMonthRange(raw, ref) || extractSpelledDateRange(raw, ref) || extractNumericDateRange(raw, ref) || extractIsoDateRange(raw, ref)) return null;
  const monthAlt = Object.keys(MONTHS).join("|");
  let match = raw.match(new RegExp(`\\b(${monthAlt})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?!\\d)`, "i"));
  let monthName;
  let dayNum;
  if (match) {
    monthName = match[1];
    dayNum = match[2];
  } else {
    match = raw.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+of\\s+(${monthAlt})\\b`, "i"));
    if (!match) return null;
    dayNum = match[1];
    monthName = match[2];
  }
  const monthIndex = MONTHS[monthName.toLowerCase()];
  const day = parseInt(dayNum, 10);
  if (monthIndex == null || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year0, monthIndex, day));
  if (probe.getUTCMonth() !== monthIndex) return null;
  const label = `${monthName.charAt(0).toUpperCase()}${monthName.slice(1).toLowerCase()} ${day}`;
  for (let year = year0; year <= year0 + 1; year++) {
    const window = windowFromCenter(Date.UTC(year, monthIndex, day), days, label, today);
    if (window) return window;
  }
  return null;
}

function applyHolidayWindow(raw, days, daysSource, referenceDate, kind) {
  const stated = days && days >= 2 ? days : null;
  const w = resolveHolidayWindow(raw, stated, referenceDate, kind);
  if (!w) return null;
  return {
    startDate: w.startDate,
    endDate: w.endDate,
    days: w.days,
    daysSource: days && days >= 2 ? daysSource : "holiday_default",
    datesSource: "holiday",
    datesAssumed: true,
    holiday: w.holiday,
  };
}

/**
 * The single place that reads the ask.
 * @param {string} text user's own words
 * @param {Date} referenceDate "today"
 * @param {{startDate:string,endDate:string,source?:string}|null} explicitRange
 *        a full month/day or ISO range already parsed by the caller
 * @param {{holiday?:string,destination?:string,length?:string}|null} answers
 *        clarificationAnswers already sent by the app
 */
export function extractTripIntent(text, referenceDate = new Date(), explicitRange = null, answers = null) {
  const raw = String(text || "");
  const stated = inferDays(raw);
  let range = explicitRange || extractSpelledDateRange(raw, referenceDate) || extractShortMonthRange(raw, referenceDate) || extractNumericDateRange(raw, referenceDate) || extractIsoDateRange(raw, referenceDate);
  let days = stated.days;
  let daysSource = stated.source;
  let startDate = null;
  let endDate = null;
  let datesSource = null;
  let datesAssumed = false;
  let holiday = null;
  let holidayAmbiguous = false;
  let lengthConflict = null;

  const holidayPick = interpretHolidayAnswer(answers?.holiday);
  const specificKind = holidayPick?.kind || detectHolidayKind(raw);
  const lengthChoice =
    answers?.length === "use_length" || answers?.length === "use_dates" ? answers.length : null;

  if (range?.startDate && range?.endDate) {
    startDate = range.startDate;
    endDate = range.endDate;
    datesSource = range.source || "explicit";
    const span = Math.round((Date.parse(`${endDate}T00:00:00.000Z`) - Date.parse(`${startDate}T00:00:00.000Z`)) / DAY_MS) + 1;
    if (stated.days && stated.days !== span && !lengthChoice) {
      lengthConflict = { stated: stated.days, span, startDate, endDate };
      days = stated.days;
      daysSource = stated.source;
    } else if (lengthChoice === "use_length" && stated.days) {
      days = stated.days;
      daysSource = stated.source || "digits";
      const startMs = Date.parse(`${startDate}T00:00:00.000Z`);
      endDate = iso(startMs + (stated.days - 1) * DAY_MS);
    } else {
      days = clampDays(span);
      daysSource = "dates";
    }
    // Explicit dates already decide the calendar. Don't also invent a holiday window.
    if (holidayPick?.custom) holiday = holidayPick.custom;
    else if (specificKind) {
      const named = resolveHolidayWindow(raw, days, referenceDate, specificKind);
      if (named?.holiday) holiday = named.holiday;
    }
  } else if (holidayPick?.custom) {
    holiday = holidayPick.custom;
  } else if (specificKind) {
    const applied = applyHolidayWindow(raw, days, daysSource, referenceDate, specificKind);
    if (applied) {
      startDate = applied.startDate;
      endDate = applied.endDate;
      days = applied.days;
      daysSource = applied.daysSource;
      datesSource = applied.datesSource;
      datesAssumed = applied.datesAssumed;
      holiday = applied.holiday;
    }
  } else if (isAmbiguousHoliday(raw)) {
    holidayAmbiguous = true;
  } else {
    const computed = resolveComputableHoliday(raw, days, referenceDate);
    if (computed) {
      startDate = computed.startDate;
      endDate = computed.endDate;
      days = computed.days;
      daysSource = stated.days && stated.days >= 2 ? stated.source : "holiday_default";
      datesSource = computed.source;
      datesAssumed = true;
      holiday = computed.holiday;
    }
  }

  // A stated length beats a window that was derived from a holiday answer.
  if (stated.days && stated.days >= 2 && answers?.holiday && startDate && datesSource === "holiday") {
    days = stated.days;
    daysSource = stated.source || daysSource;
    const startMs = Date.parse(`${startDate}T00:00:00.000Z`);
    if (Number.isFinite(startMs)) endDate = iso(startMs + (stated.days - 1) * DAY_MS);
  }

  // A formula already dated this holiday. Anything else is a name we record
  // and hand to the model with a confidence, never a silent guess.
  // A leftover token is not a holiday, so it is not a reason to ask for dates.
  const holidayPhrase = holiday || holidayAmbiguous ? null : needsHolidayDates(raw);
  if (!holiday && holidayPhrase) holiday = holidayPhrase;

  return {
    days,
    daysSource,
    startDate,
    endDate,
    datesSource,
    datesAssumed,
    holiday,
    holidayAmbiguous,
    lengthConflict,
    pace: inferPace(raw),
    travelers: inferTravelers(raw),
    interests: inferInterests(raw),
    schedule: inferScheduleConstraints(raw),
    holidayPhrase,
  };
}

/** Middle-day minimum of timed venue stops, by pace. */
export function minStopsPerDay(intent) {
  if (intent?.pace === "packed") return 4;
  if (intent?.pace === "relaxed") return 2;
  return 3;
}

/**
 * Per-day minimum. Arrival and departure days are lighter (2) but they are
 * not exempt: one rooftop bar on the last day is a thin day.
 * A one-day trip is a full day, not an arrival day.
 */
export function minStopsForDay(intent, dayIndex, dayCount) {
  const floor = minStopsPerDay(intent);
  const edge = dayCount > 1 && (dayIndex === 0 || dayIndex === dayCount - 1);
  return edge ? Math.min(floor, 2) : floor;
}

function clockMinutes(value) {
  const m = String(value || "").trim().match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

function isMealStop(item) {
  return item && item.kind === "activity" && !isTravelItem(item);
}

function isLunch(item) {
  if (!isMealStop(item)) return false;
  const text = `${item.title || ""} ${item.notes || ""}`;
  if (/\b(?:lunch|brunch)\b/i.test(text)) return true;
  const start = clockMinutes(item.startTime);
  if (start == null) return false;
  const cat = String(item.category || "").toLowerCase();
  return ["restaurant", "cafe", "bar"].includes(cat) && start >= 11 * 60 && start < 16 * 60;
}

function isDinner(item) {
  if (!isMealStop(item)) return false;
  const text = `${item.title || ""} ${item.notes || ""}`;
  if (/\b(?:dinner|supper)\b/i.test(text)) return true;
  const start = clockMinutes(item.startTime);
  if (start == null) return false;
  const cat = String(item.category || "").toLowerCase();
  return ["restaurant", "cafe", "bar", "nightlife"].includes(cat) && start >= 17 * 60 + 30;
}

function isVenueStop(item) {
  if (!item || item.kind !== "activity") return false;
  const cat = String(item.category || "").toLowerCase();
  if (cat === "hotel" || cat === "lodging" || cat === "stay" || cat === "transport") return false;
  if (isTravelItem(item)) return false;
  return true;
}

/**
 * Check a finished create_trip against the intent.
 * `items` are sanitized items (kind, category, dayIndex, startTime).
 * Returns { ok, dayCount, emptyDays, thinDays, mealDays, issues }.
 * `satisfied` upstream is this `ok` flag: a day under its minimum, a missing
 * meal on a full balanced/packed day, or a "Stay in {city}" placeholder is not satisfied.
 */
export function validateAgainstIntent(items, intent, dayCountOverride = null) {
  const dayCount = dayCountOverride ?? intent?.days ?? null;
  const issues = [];
  if (!dayCount || dayCount < 1) {
    return { ok: true, dayCount: null, emptyDays: [], thinDays: [], mealDays: [], issues };
  }

  const stops = (Array.isArray(items) ? items : []).filter(isVenueStop);
  const perDay = new Array(dayCount).fill(0);
  let outOfRange = 0;
  for (const s of stops) {
    const d = Number.isInteger(s.dayIndex) ? s.dayIndex : 0;
    if (d >= 0 && d < dayCount) perDay[d] += 1;
    else outOfRange += 1;
  }
  const emptyDays = [];
  const thinDays = [];
  perDay.forEach((n, d) => {
    const floor = minStopsForDay(intent, d, dayCount);
    if (n === 0) emptyDays.push(d);
    else if (n < floor) thinDays.push(d);
  });
  if (emptyDays.length) issues.push(`days with no stops: ${emptyDays.map((d) => d + 1).join(", ")}`);
  if (thinDays.length) {
    issues.push(
      `days under the per-day minimum: ${thinDays
        .map((d) => `${d + 1} (${perDay[d]}/${minStopsForDay(intent, d, dayCount)})`)
        .join(", ")}`
    );
  }
  if (outOfRange) issues.push(`${outOfRange} stop(s) outside day 1–${dayCount}`);
  const list = Array.isArray(items) ? items : [];
  const hasHotel = list.some(
    (i) => i && i.kind === "activity" && String(i.category || "").toLowerCase() === "hotel"
  );
  if (!hasHotel) issues.push("no hotel/base");
  const placeholders = list.filter(
    (i) => i && i.kind === "activity" && String(i.category || "").toLowerCase() === "hotel" && isPlaceholderStay(i.title)
  );
  if (placeholders.length) {
    issues.push(`placeholder stay: ${placeholders.map((i) => i.title).join(", ")}`);
  }
  // Only the first and last day of a multi-day trip may skip a meal. A day
  // that changes base in the middle is still a full day. Relaxed pace is not
  // failed for a missing meal. An evenings-only trip is not failed for a
  // missing lunch; it still needs dinner.
  const mealDays = [];
  const evenings = intent?.schedule?.window === "evenings";
  if (intent?.pace !== "relaxed") {
    for (let d = 0; d < dayCount; d++) {
      const edge = dayCount > 1 && (d === 0 || d === dayCount - 1);
      if (edge) continue;
      const dayItems = list.filter((i) => (Number.isInteger(i?.dayIndex) ? i.dayIndex : 0) === d);
      const missingLunch = !evenings && !dayItems.some(isLunch);
      const missingDinner = !dayItems.some(isDinner);
      if (missingLunch || missingDinner) mealDays.push(d);
    }
  }
  if (mealDays.length) {
    issues.push(`days missing lunch or dinner: ${mealDays.map((d) => d + 1).join(", ")}`);
  }
  return { ok: issues.length === 0, dayCount, emptyDays, thinDays, mealDays, issues, hasHotel, perDay };
}

/**
 * Make trip dates agree with the requested length.
 * - explicit user dates are never changed (their span *is* the length)
 * - otherwise a dated trip is trimmed/extended to exactly `intent.days`
 */
export function repairTripDates(trip, intent) {
  if (!trip || !intent?.days) return trip;
  if (intent.datesSource && intent.datesSource !== "holiday") return trip;
  if (trip.isDatesSet !== true || !trip.startDate) return trip;
  const start = Date.parse(`${trip.startDate}T00:00:00.000Z`);
  if (!Number.isFinite(start)) return trip;
  trip.endDate = iso(start + (intent.days - 1) * DAY_MS);
  return trip;
}
