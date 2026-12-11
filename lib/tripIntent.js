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
  { label: "Italy", value: "Italy" },
  { label: "Japan", value: "Japan" },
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
  return { named, cues, open: !named && cues.length > 0 };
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
  if (!destination && cues.length === 0) {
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
  let range = explicitRange || extractShortMonthRange(raw, referenceDate);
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
  }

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
  // A missing lunch on an arrival or departure day is not repaired. That
  // includes the trip edges and a day that is only a base change (one travel
  // leg). A day trip has two legs and still needs both meals. Relaxed pace
  // is not failed for a missing meal.
  const mealDays = [];
  if (intent?.pace !== "relaxed") {
    const legsOn = (d) => list.filter((i) => (Number.isInteger(i?.dayIndex) ? i.dayIndex : 0) === d && isTravelItem(i)).length;
    for (let d = 0; d < dayCount; d++) {
      const edge = dayCount > 1 && (d === 0 || d === dayCount - 1);
      const baseChange = legsOn(d) === 1 || legsOn(d + 1) === 1;
      if (edge || baseChange) continue;
      const dayItems = list.filter((i) => (Number.isInteger(i?.dayIndex) ? i.dayIndex : 0) === d);
      if (!dayItems.some(isLunch) || !dayItems.some(isDinner)) mealDays.push(d);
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
