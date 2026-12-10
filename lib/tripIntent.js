/**
 * Trip intent: what the user literally asked for, read once from free text and
 * enforced downstream (prompt, schema floors, validation, date repair).
 *
 * Before this module, "how many days" was a handful of regexes that only knew
 * "N days" / "a week" / "weekend". "ten days", "10 nights", "2 weeks", "a
 * fortnight", "Dec 23-30" and "for the holidays" all returned null, so every
 * downstream default (3 days, the model's own guess, 8-item floors) took over.
 *
 * Pure functions, no I/O. All dates are UTC calendar days (YYYY-MM-DD).
 */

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
export function inferDays(text) {
  const raw = String(text || "");
  if (!raw) return { days: null, source: null };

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
  // N nights = N + 1 calendar days.
  m = raw.match(new RegExp(`\\b${NUM}\\s*-?\\s*nights?\\b`, "i"));
  if (m) {
    const n = toNumber(m[1]);
    const d = clampDays(n == null ? null : n + 1);
    if (d) return { days: d, source: "nights" };
  }
  if (/\bfortnight\b/i.test(raw)) return { days: 14, source: "weeks" };
  if (/\b(?:a\s+)?week\s+and\s+a\s+half\b/i.test(raw)) return { days: 10, source: "weeks" };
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

const HOLIDAY_RE = {
  holidays: /\b(?:the\s+)?(?:holidays|holiday\s+season)\b|\b(?:winter|christmas|xmas)\s+(?:break|vacation|holidays?)\b/i,
  christmasToNewYear: /\b(?:christmas|xmas)\s+(?:to|through|thru|until|-|–)\s+new\s*year'?s?\b/i,
  christmas: /\b(?:christmas|xmas)\b(?!\s+market)/i,
  newYear: /\bnew\s*year'?s?\b|\bnye\b/i,
  thanksgiving: /\bthanksgiving\b/i,
};

/**
 * A holiday phrase -> a dated window relative to `referenceDate`.
 * Always flagged datesAssumed: the user named a holiday, not dates.
 * `days` (optional) is the length the user asked for; otherwise a default.
 */
export function resolveHolidayWindow(text, days, referenceDate = new Date()) {
  const raw = String(text || "");
  let kind = null;
  if (HOLIDAY_RE.christmasToNewYear.test(raw)) kind = "christmasToNewYear";
  else if (HOLIDAY_RE.holidays.test(raw)) kind = "holidays";
  else if (HOLIDAY_RE.thanksgiving.test(raw)) kind = "thanksgiving";
  else if (HOLIDAY_RE.christmas.test(raw)) kind = "christmas";
  else if (HOLIDAY_RE.newYear.test(raw)) kind = "newYear";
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
        const n = days ?? 7;
        return { start: Date.UTC(year, 11, 22), n, label: "the holidays" };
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

/**
 * The single place that reads the ask.
 * @param {string} text user's own words
 * @param {Date} referenceDate "today"
 * @param {{startDate:string,endDate:string,source?:string}|null} explicitRange
 *        a full month/day or ISO range already parsed by the caller
 */
export function extractTripIntent(text, referenceDate = new Date(), explicitRange = null) {
  const raw = String(text || "");
  const stated = inferDays(raw);
  let range = explicitRange || extractShortMonthRange(raw, referenceDate);
  let days = stated.days;
  let daysSource = stated.source;
  let startDate = null;
  let endDate = null;
  let datesSource = null;
  let datesAssumed = false;
  let holiday = null;

  if (range?.startDate && range?.endDate) {
    startDate = range.startDate;
    endDate = range.endDate;
    datesSource = range.source || "explicit";
    const span = Math.round((Date.parse(endDate) - Date.parse(startDate)) / DAY_MS) + 1;
    days = clampDays(span);
    daysSource = "dates";
  } else {
    // A stated length of 1 day isn't a trip window; holidays still apply.
    const w = resolveHolidayWindow(raw, days && days >= 2 ? days : null, referenceDate);
    if (w) {
      startDate = w.startDate;
      endDate = w.endDate;
      days = w.days;
      daysSource = stated.days && stated.days >= 2 ? daysSource : "holiday_default";
      datesSource = "holiday";
      datesAssumed = true;
      holiday = w.holiday;
    }
  }

  return {
    days,
    daysSource,
    startDate,
    endDate,
    datesSource,
    datesAssumed,
    holiday,
    pace: inferPace(raw),
    travelers: inferTravelers(raw),
    interests: inferInterests(raw),
  };
}

/** Minimum timed venue stops a day must have, by pace. */
export function minStopsPerDay(intent) {
  return intent?.pace === "relaxed" ? 2 : 3;
}

/**
 * Check a finished create_trip against the intent.
 * `items` are sanitized items (kind, category, dayIndex, startTime).
 * Returns { ok, dayCount, emptyDays, thinDays, issues }.
 */
export function validateAgainstIntent(items, intent, dayCountOverride = null) {
  const dayCount = dayCountOverride ?? intent?.days ?? null;
  const issues = [];
  if (!dayCount || dayCount < 1) return { ok: true, dayCount: null, emptyDays: [], thinDays: [], issues };

  const stops = (Array.isArray(items) ? items : []).filter(
    (i) => i && i.kind === "activity" && String(i.category || "").toLowerCase() !== "hotel"
  );
  const perDay = new Array(dayCount).fill(0);
  let outOfRange = 0;
  for (const s of stops) {
    const d = Number.isInteger(s.dayIndex) ? s.dayIndex : 0;
    if (d >= 0 && d < dayCount) perDay[d] += 1;
    else outOfRange += 1;
  }
  const floor = minStopsPerDay(intent);
  const emptyDays = [];
  const thinDays = [];
  perDay.forEach((n, d) => {
    if (n === 0) emptyDays.push(d);
    else if (n < floor && d !== 0 && d !== dayCount - 1) thinDays.push(d);
  });
  if (emptyDays.length) issues.push(`days with no stops: ${emptyDays.map((d) => d + 1).join(", ")}`);
  if (thinDays.length) issues.push(`days under ${floor} stops: ${thinDays.map((d) => d + 1).join(", ")}`);
  if (outOfRange) issues.push(`${outOfRange} stop(s) outside day 1–${dayCount}`);
  const hasHotel = (Array.isArray(items) ? items : []).some(
    (i) => i && i.kind === "activity" && String(i.category || "").toLowerCase() === "hotel"
  );
  if (!hasHotel) issues.push("no hotel/base");
  return { ok: issues.length === 0, dayCount, emptyDays, thinDays, issues, hasHotel };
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
