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
 * - A breakfast / "start your day" stop timed after 15:00, or with no time, is
 *   placed in the morning. A dinner / nightlife stop timed before 10:00 is
 *   shifted by 12 h (an AM/PM slip). "Dinner" in the notes of a museum, or the
 *   word "fado" / "first stop", does not by itself move the stop. An untimed
 *   dinner starts at 18:30 instead of 09:00.
 * - Other untimed stops are slotted after the stop that precedes them in the
 *   model's order (or from 09:00), into the first gap long enough for their duration.
 * - Overlaps are pushed later, keeping each stop's duration. A tail that would
 *   run past midnight is shortened so the day still has no overlaps.
 * - Items are returned grouped by day. A morning flight is first (the app
 *   sorts by time and also keeps list order). Then the hotel, then timed
 *   stops, then later flights, then checklists and reminders.
 */

const DAY_START = 9 * 60;
const DINNER_START = 18 * 60 + 30;
const LATEST_START = 22 * 60;
const DAY_END = 23 * 60 + 59;
const GAP = 15;

// "first stop" and "fado" are intentionally not cues. "First stop in Alfama
// for sunset" is a viewpoint, and Museu do Fado is a morning museum. A fado
// dinner still matches "dinner".
const MORNING_CUE =
  /\b(?:breakfast|brunch|morning|sunrise|start\s+(?:your|the)\s+day|kick\s*off\s+the\s+day|early\s+coffee|wake\s+up)\b/i;
const EVENING_CUE =
  /\b(?:dinner|supper|nightcap|nightlife|night\s+out|late[-\s]night|cocktails?|bar\s+crawl|evening\s+show)\b/i;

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

/**
 * True when this stop itself is a dinner / nightlife stop written with a morning
 * clock. A museum note that says "book dinner nearby" is not a dinner.
 */
function isEveningSlip(item, text) {
  if (!EVENING_CUE.test(text) || MORNING_CUE.test(text)) return false;
  const cat = category(item);
  if (cat === "restaurant" || cat === "bar" || cat === "nightlife") return true;
  const title = `${str(item?.title)} ${str(item?.subtitle)}`;
  return EVENING_CUE.test(title) && !MORNING_CUE.test(title);
}

/** Fix the clock mistakes the model makes most often. Returns {start, end} minutes or nulls. */
function sanitizeTimes(item) {
  let start = parseClockMinutes(item.startTime);
  let end = parseClockMinutes(item.endTime);
  const text = cueText(item);
  const morning = MORNING_CUE.test(text) && !EVENING_CUE.test(text);
  const evening = isEveningSlip(item, text);

  if (start == null) return { start: null, end: null, morning, evening };

  if (morning && start >= 15 * 60) {
    // "Start your day with coffee" at 20:45 is a wrong clock, not a late coffee.
    return { start: null, end: null, morning: true, evening: false };
  }
  if (evening && start < 10 * 60) {
    start += 12 * 60;
    if (end != null && end < 12 * 60) end += 12 * 60;
  }
  if (end == null || end <= start) end = start + defaultDurationMinutes(item);
  return { start, end, morning: false, evening: false };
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
    // Morning cues start the day. An untimed dinner starts at dinner time,
    // not at 09:00 just because nothing preceded it. Anything else follows
    // the previous stop.
    const from = t.morning
      ? DAY_START
      : t.evening
        ? Math.max(DINNER_START, previousEnd + GAP)
        : Math.max(DAY_START, previousEnd + GAP);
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

  // Keeping each duration can push the tail past midnight. Pull just that tail
  // back so stops don't collapse onto the same 23:59 timestamp.
  clampTailToDay(ordered);

  for (let i = 0; i < ordered.length; i++) {
    const row = ordered[i];
    const nextStart = i + 1 < ordered.length ? ordered[i + 1].start : Infinity;
    let end = Math.max(row.end, row.start + 15);
    // A 15-minute minimum must not overlap the next stop or run past the day.
    if (end > nextStart) end = nextStart;
    if (end > DAY_END) end = DAY_END;
    if (end <= row.start) end = Math.min(DAY_END, row.start + 1);
    row.item.startTime = formatClock(row.start);
    row.item.endTime = formatClock(end);
  }
  return ordered.map((row) => row.item);
}

/**
 * If the duration-preserving push runs past 23:59, shorten the overflowing
 * tail (minimum 15 minutes, 15-minute gaps) so every stop still has its own
 * window. Stops that already fit are not moved.
 */
function clampTailToDay(ordered) {
  const MIN = 15;
  if (ordered.length === 0) return;
  if (ordered.every((row) => row.end <= DAY_END && row.start <= DAY_END)) return;

  let split = ordered.length - 1;
  while (split > 0) {
    const windowStart = ordered[split - 1].end + GAP;
    const tailCount = ordered.length - split;
    const minNeeded = tailCount * MIN + (tailCount - 1) * GAP;
    if (DAY_END - windowStart >= minNeeded) break;
    split -= 1;
  }

  const n = ordered.length - split;
  let windowStart =
    split === 0
      ? Math.max(0, Math.min(ordered[0].start, DAY_END))
      : ordered[split - 1].end + GAP;
  let gap = GAP;
  let minDur = MIN;
  const minNeeded = n * minDur + Math.max(0, n - 1) * gap;
  if (DAY_END - windowStart < minNeeded) {
    gap = 0;
    minDur = 1;
    const latestStart = DAY_END - n * minDur;
    if (windowStart > latestStart) windowStart = Math.max(0, latestStart);
  }

  const durations = [];
  for (let i = 0; i < n; i++) {
    const row = ordered[split + i];
    durations.push(Math.max(minDur, row.end - row.start));
  }
  const budget = DAY_END - windowStart - Math.max(0, n - 1) * gap;
  let guard = 0;
  while (durations.reduce((sum, d) => sum + d, 0) > budget && guard < 100000) {
    let idx = -1;
    for (let i = n - 1; i >= 0; i--) {
      if (durations[i] > minDur && (idx < 0 || durations[i] >= durations[idx])) idx = i;
    }
    if (idx < 0) break;
    durations[idx] -= 1;
    guard += 1;
  }

  let t = windowStart;
  for (let i = 0; i < n; i++) {
    const row = ordered[split + i];
    row.start = t;
    row.end = t + durations[i];
    t = row.end + gap;
  }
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
    if (!days.has(d)) days.set(d, { flights: [], hotels: [], stops: [], rest: [] });
    const bucket = days.get(d);
    if (item?.kind === "flight") bucket.flights.push(item);
    else if (isHotel(item)) bucket.hotels.push(item);
    else if (isStop(item)) bucket.stops.push(item);
    else bucket.rest.push(item);
  }

  const out = [];
  for (const d of [...days.keys()].sort((a, b) => a - b)) {
    const bucket = days.get(d);
    const flights = [...bucket.flights].sort(
      (a, b) => (parseClockMinutes(a.startTime) ?? 0) - (parseClockMinutes(b.startTime) ?? 0)
    );
    // Morning flights lead the day. A later flight stays in the afternoon.
    const morning = flights.filter((item) => (parseClockMinutes(item.startTime) ?? 0) < 12 * 60);
    const later = flights.filter((item) => (parseClockMinutes(item.startTime) ?? 0) >= 12 * 60);
    out.push(...morning, ...bucket.hotels, ...layoutStops(bucket.stops), ...later, ...bucket.rest);
  }
  return out;
}

/** True when any stop on a day lacks a usable time (for logging / evals). */
export function countUntimedStops(items) {
  if (!Array.isArray(items)) return 0;
  return items.filter((item) => isStop(item) && parseClockMinutes(item.startTime) == null).length;
}
