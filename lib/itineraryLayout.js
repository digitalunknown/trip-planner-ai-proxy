/**
 * Deterministic day layout for itinerary answers (plan_day, create_trip).
 *
 * The model is good at picking places and weak at clock arithmetic: it leaves
 * some stops untimed, writes "8:45 PM" where it meant 08:45, overlaps stops,
 * and returns items out of order. This pass runs after the model and before the
 * client, so every day reads morning → night with no overlaps.
 *
 * Rules, per day (dayIndex; null counts as day 0):
 * - Times are normalised to "HH:mm" (accepts HH:mm, H:mm, h:mm AM/PM, ISO-8601;
 *   ISO keeps the wall-clock time as written — the model writes destination time).
 * - A stop that says it is a morning / breakfast / "start your day" stop but is
 *   timed after 15:00 has its times dropped and is re-slotted. A dinner /
 *   nightlife stop timed before 10:00 is shifted by 12 h (an AM/PM slip).
 * - Untimed stops are slotted after the stop that precedes them in the model's
 *   order (or from 09:00), into the first gap long enough for their duration.
 * - Overlaps are pushed later, keeping each stop's duration.
 * - Items are returned grouped by day; within a day, hotel first, then timed
 *   stops by start time, then checklists / reminders / flights in model order.
 */

const DAY_START = 9 * 60;
const LATEST_START = 22 * 60;
const GAP = 15;

const MORNING_CUE =
  /\b(?:breakfast|brunch|morning|sunrise|start\s+(?:your|the)\s+day|kick\s*off\s+the\s+day|first\s+stop|early\s+coffee|wake\s+up)\b/i;
const EVENING_CUE =
  /\b(?:dinner|supper|nightcap|nightlife|night\s+out|late[-\s]night|cocktails?|bar\s+crawl|fado|evening\s+show)\b/i;

function str(v) {
  return typeof v === "string" ? v : "";
}

/** Minutes after midnight for a model time string, or null. */
export function parseClockMinutes(value) {
  const raw = str(value).trim();
  if (!raw) return null;

  // ISO-8601 date-time: keep the wall-clock part as written.
  let m = raw.match(/^\d{4}-\d{2}-\d{2}[T\s](\d{1,2}):(\d{2})/);
  if (m) return toMinutes(+m[1], +m[2]);

  // 12-hour clock: "8:45 PM", "8 pm", "08:45am".
  m = raw.match(/^(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\.?$/i);
  if (m) {
    let h = +m[1] % 12;
    if (m[3].toLowerCase() === "p") h += 12;
    return toMinutes(h, m[2] ? +m[2] : 0);
  }

  // 24-hour clock: "08:45", "8:45", "08:45:00".
  m = raw.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (m) return toMinutes(+m[1], +m[2]);

  return null;
}

function toMinutes(h, min) {
  if (!Number.isInteger(h) || !Number.isInteger(min)) return null;
  if (h === 24 && min === 0) return 24 * 60 - 1;
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

export function formatClock(minutes) {
  const clamped = Math.max(0, Math.min(Math.round(minutes), 23 * 60 + 59));
  const h = String(Math.floor(clamped / 60)).padStart(2, "0");
  const m = String(clamped % 60).padStart(2, "0");
  return `${h}:${m}`;
}

function category(item) {
  return str(item?.category).trim().toLowerCase();
}

function isHotel(item) {
  return item?.kind === "activity" && ["hotel", "lodging", "stay"].includes(category(item));
}

function isStop(item) {
  return item?.kind === "activity" && !isHotel(item);
}

export function defaultDurationMinutes(item) {
  switch (category(item)) {
    case "cafe":
      return 60;
    case "restaurant":
    case "bar":
      return 75;
    case "museum":
    case "attraction":
      return 120;
    case "park":
    case "hike":
    case "beach":
      return 120;
    case "viewpoint":
      return 45;
    case "shopping":
      return 90;
    case "nightlife":
      return 120;
    default:
      return 90;
  }
}

function cueText(item) {
  return `${str(item?.title)} ${str(item?.subtitle)} ${str(item?.notes)}`;
}

/** Fix the clock mistakes the model makes most often. Returns {start, end} minutes or nulls. */
function sanitizeTimes(item) {
  let start = parseClockMinutes(item.startTime);
  let end = parseClockMinutes(item.endTime);
  if (start == null) return { start: null, end: null, morning: false };

  const text = cueText(item);
  const morning = MORNING_CUE.test(text) && !EVENING_CUE.test(text);
  const evening = EVENING_CUE.test(text) && !MORNING_CUE.test(text);

  if (morning && start >= 15 * 60) {
    // "Start your day with coffee" at 20:45 is a wrong clock, not a late coffee.
    return { start: null, end: null, morning: true };
  }
  if (evening && start < 10 * 60 && start + 12 * 60 < 24 * 60) {
    start += 12 * 60;
    if (end != null && end < 12 * 60) end += 12 * 60;
  }
  if (end == null || end <= start) end = start + defaultDurationMinutes(item);
  return { start, end, morning: false };
}

function firstFreeStart(from, duration, occupied) {
  let start = from;
  for (const [s, e] of occupied) {
    if (start + duration <= s) break;
    if (start < e + GAP) start = Math.max(start, e + GAP);
  }
  return start;
}

/** Lay out one day's stops. Mutates and returns the stops in time order. */
function layoutStops(stops) {
  const occupied = [];
  const timing = new Map();
  for (const item of stops) {
    const t = sanitizeTimes(item);
    timing.set(item, t);
    if (t.start != null) occupied.push([t.start, t.end]);
  }
  occupied.sort((a, b) => a[0] - b[0]);

  // Untimed stops follow whatever preceded them in the model's order.
  let previousEnd = DAY_START - GAP;
  for (const item of stops) {
    const t = timing.get(item);
    if (t.start != null) {
      previousEnd = t.end;
      continue;
    }
    const duration = defaultDurationMinutes(item);
    // A morning stop that came back with an evening clock starts the day.
    const from = t.morning ? DAY_START : Math.max(DAY_START, previousEnd + GAP);
    let start = firstFreeStart(from, duration, occupied);
    if (start > LATEST_START) start = firstFreeStart(DAY_START, duration, occupied);
    t.start = start;
    t.end = start + duration;
    occupied.push([t.start, t.end]);
    occupied.sort((a, b) => a[0] - b[0]);
    previousEnd = t.end;
  }

  const ordered = stops
    .map((item, order) => ({ item, order, ...timing.get(item) }))
    .sort((a, b) => a.start - b.start || a.order - b.order);

  // Push overlaps later, keeping each stop's duration.
  let cursor = -Infinity;
  for (const row of ordered) {
    if (row.start < cursor) {
      const duration = row.end - row.start;
      row.start = cursor;
      row.end = row.start + duration;
    }
    cursor = row.end + GAP;
  }

  for (const row of ordered) {
    row.item.startTime = formatClock(row.start);
    row.item.endTime = formatClock(Math.max(row.end, row.start + 15));
  }
  return ordered.map((row) => row.item);
}

/**
 * Order and time an itinerary's items day by day.
 * `items` are sanitized items (kind, dayIndex, startTime, endTime, category…).
 */
export function layoutItinerary(items) {
  if (!Array.isArray(items) || items.length === 0) return items;

  const days = new Map();
  const dayOf = (item) => (Number.isInteger(item?.dayIndex) && item.dayIndex >= 0 ? item.dayIndex : 0);
  for (const item of items) {
    const d = dayOf(item);
    if (!days.has(d)) days.set(d, { hotels: [], stops: [], rest: [] });
    const bucket = days.get(d);
    if (isHotel(item)) bucket.hotels.push(item);
    else if (isStop(item)) bucket.stops.push(item);
    else bucket.rest.push(item);
  }

  const out = [];
  for (const d of [...days.keys()].sort((a, b) => a - b)) {
    const bucket = days.get(d);
    out.push(...bucket.hotels, ...layoutStops(bucket.stops), ...bucket.rest);
  }
  return out;
}

/** True when any stop on a day lacks a usable time (for logging / evals). */
export function countUntimedStops(items) {
  if (!Array.isArray(items)) return 0;
  return items.filter((item) => isStop(item) && parseClockMinutes(item.startTime) == null).length;
}
