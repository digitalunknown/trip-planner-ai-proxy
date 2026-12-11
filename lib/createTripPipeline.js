/**
 * create_trip generation, built for speed and for a clean day-by-day shape.
 *
 * Why this exists (measured on the live proxy, Dec 10 2026): one Gemini call
 * wrote ~20 items x ~235 tokens each (4.7k output tokens) plus 1.9–3.1k
 * thinking tokens, ~250 tokens/s, so 22–36 s whatever the trip length.
 * Most of those tokens were never used: a UUID per item, `include`, `dayID`,
 * `subtitle`, three flight fields, `confidence`, `sourceSnippet`, `dayLabel`.
 *
 * 1. COMPACT schema: only the fields the app reads. The proxy re-adds the
 *    constant fields (id, include, dayLabel, ...) in sanitizeItem, so the
 *    wire format to the app is unchanged.
 * 2. For trips of CHUNK_MIN_DAYS+ days: a tiny SKELETON (one base city and
 *    1–2 venue anchors per day — no packing essay, no hotel prose) followed
 *    by day CHUNKS (<= CHUNK_DAYS days each) generated in PARALLEL. Each
 *    chunk is told its own anchors and the other days' anchors so it does
 *    not repeat them. Wall time is skeleton + the slowest chunk.
 *    The skeleton used to add 3–4.5s. It is now a few hundred tokens at
 *    thinking "minimal" with a 1024 output cap. Estimated ~1–2s. Not
 *    remeasured live in this change (no Gemini key on the agent). Chunk 1
 *    is not started in parallel: it needs the city and anchor assignment,
 *    which is also what stops the cross-chunk duplicates.
 * 3. After the chunks, a deterministic pass drops duplicate venues (normalized
 *    name or same pin) and the caller refills any day that falls under the
 *    per-day minimum. The same pass emits one hotel per base-city span and a
 *    travel activity on each city-change day.
 * 4. fillDays(): targeted repair for days that are empty OR under the minimum.
 *
 * Everything takes `callGemini(message, options)` so it is testable offline.
 *
 * Ground travel is kind "activity" + category "other". PlaceType has no
 * transport case; an unknown category becomes .other (map-pin). The day board
 * already draws activities with that pin. A flight is kind "flight": the app
 * commits that kind as TravelMode.flight and the card shows from → to.
 * applySeedItems has no ground travelMode, so a train must not be kind flight.
 */

import { formatClock, parseClockMinutes } from "./itineraryLayout.js";

export const CHUNK_MIN_DAYS = 6;
export const CHUNK_DAYS = 5;
/** Skeleton is a city list, not a plan. minimal thinking, tiny output. */
export const SKELETON_THINKING_LEVEL = "minimal";
export const SKELETON_MAX_OUTPUT_TOKENS = 1024;

const COMPACT_KINDS = ["activity", "checklist", "reminder"];

export function compactItemSchema() {
  return {
    type: "object",
    properties: {
      kind: { type: "string", enum: COMPACT_KINDS },
      category: { type: "string" },
      dayIndex: { type: "integer" },
      title: { type: "string" },
      location: { type: "string" },
      notes: { type: "string" },
      startTime: { type: "string", nullable: true },
      endTime: { type: "string", nullable: true },
      checklistItemsText: { type: "string" },
      // Offered, never required (Gemini 400s when `required` grows with minItems).
      latitude: { type: "number", nullable: true },
      longitude: { type: "number", nullable: true },
    },
    required: ["kind", "category", "dayIndex", "title", "location", "notes", "startTime", "endTime"],
  };
}

const COMPACT_TRIP_PROPERTIES = {
  name: { type: "string" },
  destination: { type: "string" },
  isDatesSet: { type: "boolean" },
  startDate: { type: "string", nullable: true },
  endDate: { type: "string", nullable: true },
  unscheduledDaysCount: { type: "integer" },
  summary: { type: "string" },
};
const COMPACT_TRIP_REQUIRED = Object.keys(COMPACT_TRIP_PROPERTIES);

/** One-call schema (trips under CHUNK_MIN_DAYS): trip shell + compact items. */
export function buildCompactCreateTripSchema(minItems = 0, intents = ["get_started", "full_itinerary", "clarification_needed"]) {
  const floor = Math.max(0, Math.min(Number(minItems) || 0, 8));
  const items = { type: "array", items: compactItemSchema() };
  if (floor > 0) items.minItems = floor;
  return {
    type: "object",
    properties: {
      intent: { type: "string", enum: intents },
      clarificationNeeded: { type: "boolean" },
      clarificationPrompt: { type: "string" },
      trip: { type: "object", properties: COMPACT_TRIP_PROPERTIES, required: COMPACT_TRIP_REQUIRED },
      items,
    },
    required: ["intent", "clarificationNeeded", "clarificationPrompt", "trip", "items"],
  };
}

/**
 * Cities and anchors only. No enums, no minItems, no packing/hotel prose.
 * A fatter skeleton (trip shell + hotel + packing + reminders + area essays)
 * was 3–4.5s before the chunks could start.
 */
export function buildSkeletonSchema() {
  return {
    type: "object",
    properties: {
      tripName: { type: "string" },
      destination: { type: "string" },
      days: {
        type: "array",
        items: {
          type: "object",
          properties: {
            city: { type: "string" },
            anchors: { type: "array", items: { type: "string" } },
          },
          required: ["city"],
        },
      },
    },
    required: ["tripName", "destination", "days"],
  };
}

export function buildDayChunkSchema() {
  return {
    type: "object",
    properties: { items: { type: "array", items: compactItemSchema() } },
    required: ["items"],
  };
}

/** Split D days into near-equal chunks of at most CHUNK_DAYS. 10 -> [0-4][5-9]; 14 -> 5,5,4. */
export function chunkDays(dayCount, size = CHUNK_DAYS) {
  const n = Math.max(0, Math.floor(dayCount));
  const chunks = Math.max(1, Math.ceil(n / size));
  const base = Math.floor(n / chunks);
  let extra = n % chunks;
  const out = [];
  let next = 0;
  for (let c = 0; c < chunks && next < n; c++) {
    const len = base + (extra > 0 ? 1 : 0);
    if (extra > 0) extra -= 1;
    out.push(Array.from({ length: len }, (_, i) => next + i));
    next += len;
  }
  return out;
}

/** Nights to prefer in one base. Relaxed stays longer; packed can move sooner. */
export function minNightsPerBase(pace) {
  if (pace === "relaxed") return 4;
  if (pace === "packed") return 2;
  return 3;
}

/** How many bases a trip of this length should stay under. */
export function maxBases(dayCount, pace) {
  const n = Math.max(1, Math.floor(Number(dayCount) || 1));
  return Math.max(1, Math.ceil(n / minNightsPerBase(pace)));
}

export function buildSkeletonSystemPrompt({ dayCount, pace = "balanced" }) {
  const nights = minNightsPerBase(pace);
  return `You frame a trip in one small JSON object. Another step writes each day's stops from your frame.

- tripName: a short title. destination: the trip's main place (city, region, or country).
- days: EXACTLY ${dayCount} objects, in order, one per day.
- city: the base city slept in that night. This is a ${pace} trip: stay at least ${nights} nights in a base before moving (longer when the pace is relaxed). Do not use a one-night base unless a same-day return is unrealistic. See a nearby place from the base instead (Nara from Kyoto, a ski hill from the nearest town). A short hop such as Hakone can be 1–2 nights. A one-city trip uses that city every day.
- anchors: 1 or 2 real venue names that day must include (a museum, a neighborhood market, or the sight of a day trip). No descriptions, no hotels, no meals.
Return only that JSON.`;
}

export function buildDayChunkSystemPrompt({ humanDayRules, categories }) {
  return `You are TripStacks AI. Write the day-by-day stops for specific days of an existing trip. The trip and the per-day city and anchor venues are given. Return ONLY JSON for the schema.

Each item:
- kind "activity" for every stop (meals included). category is one of: ${categories.join(", ")}.
- dayIndex: the 0-based day it belongs to. Only the days you were asked for.
- title: the real venue name. location: street address or "venue, city" that a maps search finds. notes: one short sentence (max 12 words).
- startTime and endTime: local "HH:mm" 24-hour. Stops in a day are in time order, morning to night, no overlaps.
- latitude/longitude: approximate, when you are confident.
- Include each day's anchor venues on that day. Never use a venue listed under doNotUse, and never repeat a venue across days.
- Do NOT add checklist, reminder, or travel items. The only stay you add is the one hotelsRequested asks for: one real named hotel (category hotel, a real property name, the neighborhood, latitude and longitude) on that dayIndex. Never title it "Stay in".
- When pace is balanced or packed, every day that is not the arrival or departure day needs lunch (a restaurant around 12:30–14:00) and dinner (a restaurant around 19:00–21:00).

${humanDayRules}`;
}

const TRAVEL_TITLE = /^(?:train|bus|drive|flight|ferry|travel)\s+to\b/i;

/** A city-change leg. Ground legs are activities; long-haul is kind flight. */
export function isTravelItem(item) {
  if (!item) return false;
  if (item.kind === "flight") return true;
  if (TRAVEL_TITLE.test(String(item.title || ""))) return true;
  return String(item.category || "").toLowerCase() === "transport";
}

/** Last-resort stay the model used to emit instead of a property name. */
export function isPlaceholderStay(title) {
  return /^stay in\b/i.test(String(title || "").trim());
}

function isHotelItem(item) {
  if (!item || item.kind === "checklist" || item.kind === "reminder" || item.kind === "flight") return false;
  const cat = String(item.category || "").toLowerCase();
  return cat === "hotel" || cat === "lodging" || cat === "stay";
}

function isStop(item) {
  return item && item.kind === "activity" && !isHotelItem(item);
}

function isVenueStop(item) {
  if (!isStop(item)) return false;
  if (isTravelItem(item)) return false;
  return true;
}

/** Titles used by a list of items, lower-cased. */
function titleSet(items) {
  return new Set(items.map((i) => String(i?.title || "").trim().toLowerCase()).filter(Boolean));
}

/** "St. Stephen's Cathedral" and "st stephens cathedral" are the same venue. */
export function normalizeVenueName(title) {
  return String(title || "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(?:the|a|an)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const VENUE_SUFFIX = /^(?:cathedral|church|basilica|museum|palace|market|square|park|abbey|temple|chapel)$/;

function sameVenueName(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  // "st stephen s cathedral" and "st stephen s" are the same stop. A bare
  // includes() check is not: "dinner 1" is a prefix of "dinner 10".
  const core = (s) => s.split(" ").filter((w) => !VENUE_SUFFIX.test(w)).join(" ");
  const left = core(a);
  const right = core(b);
  return left.length >= 8 && left === right;
}

const NAME_STOP = new Set(["del", "della", "delle", "dei", "di", "de", "des", "du", "la", "le", "el", "of", "da", "das", "dos"]);
const SQUARE_WORD = new Set(["piazza", "plaza", "place", "square", "platz", "praza"]);
const LANDMARK_GROUPS = [
  ["cathedral", "duomo", "dom", "cattedrale"],
  ["basilica"],
  ["palace", "palazzo", "palais"],
  ["church", "chiesa", "kirche"],
  ["castle", "castello", "castel"],
];
const LANDMARK_WORD = new Set(LANDMARK_GROUPS.flat());

function landmarkSignature(name) {
  const words = String(name || "").split(" ").filter((w) => w && !NAME_STOP.has(w));
  let type = null;
  const leftovers = [];
  let isSquare = false;
  for (const w of words) {
    if (SQUARE_WORD.has(w)) {
      isSquare = true;
      continue;
    }
    const group = LANDMARK_GROUPS.find((g) => g.includes(w));
    if (group) {
      type = group[0];
      continue;
    }
    leftovers.push(w);
  }
  return { type, leftovers, isSquare };
}

function leftoversOverlap(a, b) {
  return a.some((x) =>
    b.some((y) => x === y || (Math.min(x.length, y.length) >= 4 && (x.startsWith(y) || y.startsWith(x))))
  );
}

function locationTokens(item) {
  return normalizeVenueName(item?.location || "")
    .split(" ")
    .filter((w) => w.length >= 4 && !NAME_STOP.has(w) && !SQUARE_WORD.has(w) && !LANDMARK_WORD.has(w));
}

/** Two locations that each name a place and share none of those words. */
function locationsConflict(a, b) {
  const left = locationTokens(a);
  const right = locationTokens(b);
  if (!left.length || !right.length) return false;
  return !leftoversOverlap(left, right);
}

/**
 * "Milan Cathedral" and "Piazza del Duomo" are one landmark. Two cathedrals
 * in different cities are not: leftover names must agree, and locations that
 * name different places block the match.
 */
function sameLandmark(itemA, itemB) {
  const A = landmarkSignature(normalizeVenueName(itemA?.title));
  const B = landmarkSignature(normalizeVenueName(itemB?.title));
  if (!A.type || A.type !== B.type) return false;
  if (locationsConflict(itemA, itemB)) return false;
  if (A.leftovers.length && B.leftovers.length) return leftoversOverlap(A.leftovers, B.leftovers);
  return A.isSquare || B.isSquare || A.leftovers.length === 0 || B.leftovers.length === 0;
}

function namesShareToken(a, b) {
  const tokens = new Set(String(a || "").split(" ").filter((w) => w.length >= 5));
  return String(b || "").split(" ").some((w) => w.length >= 5 && tokens.has(w));
}

function finiteCoord(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function milesApart(a, b) {
  // null coordinates are not a pin. Number(null) is 0, which would otherwise
  // collapse every unlocated stop onto the same point and delete the day.
  const lat1 = finiteCoord(a?.latitude);
  const lon1 = finiteCoord(a?.longitude);
  const lat2 = finiteCoord(b?.latitude);
  const lon2 = finiteCoord(b?.longitude);
  if (lat1 == null || lon1 == null || lat2 == null || lon2 == null) return null;
  const p = Math.PI / 180;
  const dLat = (lat2 - lat1) * p;
  const dLon = (lon2 - lon1) * p;
  const x =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * p) * Math.cos(lat2 * p) * Math.sin(dLon / 2) ** 2;
  return 2 * 3958.8 * Math.asin(Math.min(1, Math.sqrt(x)));
}

/**
 * Drop a later stop that repeats an earlier one, by normalized name or by
 * sitting on the same pin (~80m). Hotels and travel legs are kept.
 * Returns { items, droppedDays } so the caller can refill the gap.
 */
export function dedupeStops(items) {
  const kept = [];
  const venues = [];
  const droppedDays = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!isVenueStop(item)) {
      kept.push(item);
      continue;
    }
    const name = normalizeVenueName(item.title);
    const dup = venues.find((v) => {
      if (sameVenueName(v.name, name) || sameLandmark(v.item, item)) return true;
      // Same pin only counts when the names also agree. A model often stamps
      // every stop in a city with one centroid; those are different venues.
      const miles = milesApart(v.item, item);
      return miles != null && miles < 0.05 && namesShareToken(v.name, name);
    });
    if (dup) {
      if (Number.isInteger(item.dayIndex)) droppedDays.push(item.dayIndex);
      continue;
    }
    venues.push({ name, item });
    kept.push(item);
  }
  return { items: kept, droppedDays: [...new Set(droppedDays)] };
}

const CJK_OR_KANA = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;

function tokenMixesScripts(token) {
  return /[A-Za-z]/.test(token) && CJK_OR_KANA.test(token);
}

/**
 * "Gargiレー / Garfinkel's" is two candidates smashed together, not a venue.
 * Drop any token that mixes Latin with CJK/kana/hangul, and when the title is
 * "A / B" keep the side that is a single script.
 */
export function cleanMixedScriptTitle(title) {
  const raw = String(title || "").trim();
  if (!raw) return "";
  const parts = raw.split(/\s+\/\s+/).map((s) => s.trim()).filter(Boolean);
  const pieces = parts.length > 1 ? parts : [raw];
  const cleanPart = (part) =>
    part
      .split(/\s+/)
      .filter((token) => token && !tokenMixesScripts(token))
      .join(" ")
      .trim();
  if (parts.length > 1) {
    const singleScript = parts.filter((p) => !p.split(/\s+/).some(tokenMixesScripts)).map(cleanPart).filter(Boolean);
    if (singleScript.length) return singleScript.sort((a, b) => b.length - a.length)[0];
  }
  const cleaned = pieces.map(cleanPart).filter(Boolean);
  return cleaned[0] || "";
}

export function normalizeCityKey(city) {
  return String(city || "")
    .split(",")[0]
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(?:the|city|of)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Consecutive days with the same base city. Missing city falls back to the trip destination, not the neighborhood. */
export function citySpans(dayPlans, dayCount, fallbackCity = "") {
  const spans = [];
  const n = Math.max(0, Math.floor(dayCount));
  for (let d = 0; d < n; d++) {
    const city = String(dayPlans?.[d]?.city || fallbackCity || "").trim() || fallbackCity || "the destination";
    const key = normalizeCityKey(city) || city.toLowerCase();
    const last = spans[spans.length - 1];
    if (last && last.key === key) last.days.push(d);
    else spans.push({ key, city, days: [d] });
  }
  return spans;
}

function blankItem(fields) {
  return {
    kind: "activity",
    category: "",
    dayIndex: 0,
    title: "",
    location: "",
    notes: "",
    startTime: null,
    endTime: null,
    latitude: null,
    longitude: null,
    checklistItemsText: "",
    ...fields,
  };
}

/** "Base for day 4." or "Base for days 4-6." Never "Base for days 4-4." */
export function baseStayNote(span) {
  const start = span.days[0] + 1;
  const end = span.days[span.days.length - 1] + 1;
  if (start === end) return `Base for day ${start}.`;
  return `Base for days ${start}-${end}.`;
}

/**
 * Duration from the haversine between the two bases.
 * Under ~20 miles is a drive, under ~280 a train, otherwise a flight.
 * Missing coordinates stay a 2-hour train — Number(null) is 0 and must not
 * look like a same-city hop.
 */
export function planTravelLeg(fromCity, toCity, fromCoord, toCoord) {
  const miles = milesApart(
    { latitude: fromCoord?.latitude, longitude: fromCoord?.longitude },
    { latitude: toCoord?.latitude, longitude: toCoord?.longitude }
  );
  let mode;
  let minutes;
  if (miles == null) {
    mode = "train";
    minutes = 120;
  } else if (miles < 20) {
    mode = "drive";
    minutes = Math.max(30, Math.round((miles / 25) * 60) + 10);
  } else if (miles < 280) {
    mode = "train";
    minutes = Math.min(360, Math.max(45, Math.round((miles / 65) * 60) + 35));
  } else {
    mode = "flight";
    minutes = Math.min(480, Math.max(150, Math.round((miles / 480) * 60) + 150));
  }
  const start = 8 * 60;
  const word = mode === "drive" ? "Drive" : mode === "flight" ? "Flight" : "Train";
  return {
    mode,
    minutes,
    miles,
    title: `${word} to ${toCity}`,
    startTime: formatClock(start),
    endTime: formatClock(start + minutes),
    kind: mode === "flight" ? "flight" : "activity",
    // "other" is a PlaceType the app draws (map-pin). "transport" is not.
    category: mode === "flight" ? "" : "other",
  };
}

function stayMatchesCity(stay, span) {
  const blob = normalizeCityKey(`${stay?.location || ""} ${stay?.title || ""}`);
  if (!blob || !span?.key) return false;
  return blob.includes(span.key) || span.key.includes(blob);
}

function pickStay(span, { chunkHotels, hotel, namedStay, single }) {
  if (single && namedStay) {
    return { title: namedStay, location: span.city, latitude: null, longitude: null };
  }
  const list = Array.isArray(chunkHotels) ? chunkHotels : [];
  const named = (h) => h && String(h.title || "").trim() && !isPlaceholderStay(h.title);
  const fromChunk =
    list.find((h) => named(h) && h.dayIndex === span.days[0]) ||
    list.find((h) => named(h) && stayMatchesCity(h, span));
  if (fromChunk) {
    return {
      title: String(fromChunk.title).trim(),
      location: fromChunk.location || span.city,
      latitude: finiteCoord(fromChunk.latitude),
      longitude: finiteCoord(fromChunk.longitude),
    };
  }
  const model = hotel && hotel.title ? hotel : null;
  if (model && !isPlaceholderStay(model.title) && (single || stayMatchesCity(model, span))) {
    return {
      title: String(model.title).trim(),
      location: model.location || span.city,
      latitude: finiteCoord(model.latitude),
      longitude: finiteCoord(model.longitude),
    };
  }
  return { title: `Stay in ${span.city}`, location: span.city, latitude: null, longitude: null };
}

/**
 * One hotel per base-city span, and a morning travel leg when the base changes.
 * A named hotel from the chunk that covers the span's first day wins. "Stay in
 * {city}" is only the fallback when nothing named came back.
 * Ground legs are activities (category "other"). Flights use kind "flight"
 * because the app draws that card as from → to.
 */
export function buildCityPlanItems({ dayPlans, dayCount, hotel, namedStay, fallbackCity, chunkHotels }) {
  const spans = citySpans(dayPlans, dayCount, fallbackCity);
  const items = [];
  let prevStay = null;
  spans.forEach((span, i) => {
    const picked = pickStay(span, {
      chunkHotels,
      hotel,
      namedStay,
      single: spans.length === 1,
    });
    const stay = blankItem({
      category: "hotel",
      dayIndex: span.days[0],
      title: picked.title,
      location: picked.location || span.city,
      notes: spans.length > 1 ? baseStayNote(span) : "",
      latitude: picked.latitude,
      longitude: picked.longitude,
    });
    items.push(stay);
    if (i > 0) {
      const prev = spans[i - 1];
      const leg = planTravelLeg(prev.city, span.city, prevStay, stay);
      items.push(
        blankItem({
          kind: leg.kind,
          category: leg.category,
          dayIndex: span.days[0],
          title: leg.title,
          location: `${prev.city} to ${span.city}`,
          notes: leg.miles != null ? `About ${Math.round(leg.miles)} miles by ${leg.mode}.` : `Estimated ${leg.mode}.`,
          startTime: leg.startTime,
          endTime: leg.endTime,
          flightFromCode: leg.kind === "flight" ? prev.city : "",
          flightToCode: leg.kind === "flight" ? span.city : "",
        })
      );
    }
    prevStay = stay;
  });
  return { spans, items };
}

/**
 * Fold a one-night base into the previous base. Anchors stay on that day, so
 * the sight becomes a day trip. The arrival night is kept (there is no previous
 * base), and so is a one-night return to the city the trip started in.
 * Two-night stays (Hakone) are kept; the skeleton prompt is what asks for longer bases.
 */
export function mergeShortBases(dayPlans) {
  const plans = (Array.isArray(dayPlans) ? dayPlans : []).map((d) => ({
    ...d,
    anchors: [...(d?.anchors || [])],
  }));
  if (plans.length < 2) return plans;
  let guard = 0;
  while (guard++ < plans.length) {
    const spans = citySpans(plans, plans.length, "");
    if (spans.length <= 1) break;
    const idx = spans.findIndex((span, i) => {
      if (i === 0 || span.days.length !== 1) return false;
      if (i === spans.length - 1 && span.key === spans[0].key) return false;
      return true;
    });
    if (idx < 0) break;
    const neighbor = spans[idx - 1];
    for (const d of spans[idx].days) plans[d] = { ...plans[d], city: neighbor.city };
  }
  return plans;
}

/**
 * Put a travel leg in the morning and move that day's venue stops to after it.
 * Layout already pushes overlapping activities, but a kind "flight" is not a
 * stop on the timeline, so the shift has to happen before layout.
 */
export function shiftStopsAfterTravel(items) {
  const list = (Array.isArray(items) ? items : []).map((item) => ({ ...item }));
  const byDay = new Map();
  for (const item of list) {
    const d = Number.isInteger(item.dayIndex) ? item.dayIndex : 0;
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(item);
  }
  for (const dayItems of byDay.values()) {
    const leg = dayItems.find((item) => isTravelItem(item));
    if (!leg) continue;
    const legEnd = parseClockMinutes(leg.endTime);
    if (legEnd == null) continue;
    let cursor = legEnd + 15;
    const venues = dayItems.filter((item) => isVenueStop(item));
    const timed = venues
      .filter((item) => parseClockMinutes(item.startTime) != null)
      .sort((a, b) => parseClockMinutes(a.startTime) - parseClockMinutes(b.startTime));
    for (const item of timed) {
      const start = parseClockMinutes(item.startTime);
      const end = parseClockMinutes(item.endTime);
      const dur = end != null && end > start ? end - start : 90;
      if (start < cursor) {
        item.startTime = formatClock(cursor);
        item.endTime = formatClock(cursor + dur);
        cursor += dur + 15;
      } else {
        cursor = Math.max(cursor, (end != null && end > start ? end : start + dur) + 15);
      }
    }
    if (leg.kind === "flight") {
      for (const item of venues) {
        if (parseClockMinutes(item.startTime) != null) continue;
        item.startTime = formatClock(cursor);
        item.endTime = formatClock(cursor + 90);
        cursor += 105;
      }
    }
  }
  return list;
}

function anchorsOf(dayPlans, indexes) {
  const out = [];
  for (const d of indexes) {
    for (const anchor of dayPlans?.[d]?.anchors || []) {
      const name = String(anchor || "").trim();
      if (name) out.push(name);
    }
  }
  return out;
}

function normalizeDayPlans(rawDays, dayCount, destination) {
  const days = Array.isArray(rawDays) ? rawDays : [];
  const plans = [];
  for (let d = 0; d < dayCount; d++) {
    const day = days[d] && typeof days[d] === "object" ? days[d] : {};
    const city = String(day.city || "").trim() || destination;
    const anchors = Array.isArray(day.anchors)
      ? day.anchors.map((a) => String(a || "").trim()).filter(Boolean).slice(0, 3)
      : [];
    plans.push({
      city,
      area: String(day.area || city).trim(),
      theme: String(day.theme || "").trim(),
      anchors,
    });
  }
  return plans;
}

function tripFromSkeleton(s, dayCount) {
  const fromTrip = s?.trip && typeof s.trip === "object" ? s.trip : null;
  const destination = String(s?.destination || fromTrip?.destination || "").trim();
  const name = String(s?.tripName || fromTrip?.name || destination || "").trim();
  if (!destination && !name) return null;
  if (fromTrip) {
    return { ...fromTrip, name: fromTrip.name || name, destination: fromTrip.destination || destination };
  }
  return {
    name: name || destination,
    destination: destination || name,
    isDatesSet: false,
    startDate: null,
    endDate: null,
    unscheduledDaysCount: dayCount,
    summary: "",
  };
}

/**
 * Generate the stops for `dayIndexes` (one parallel-safe call).
 * Returns { ok, items } with items filtered to the requested days.
 */
export async function generateDayChunk({
  callGemini,
  userMessage,
  trip,
  hotel,
  dayPlans,
  dayIndexes,
  dayCount,
  stopsGuide,
  pace,
  travelers,
  systemInstruction,
  ask = "",
  avoidTitles = [],
  excludeTitles = [],
  requestHotels = true,
}) {
  const first = dayIndexes[0];
  const last = dayIndexes[dayIndexes.length - 1];
  const doNotUse = [...excludeTitles, ...avoidTitles].map((t) => String(t || "").trim()).filter(Boolean);
  const seen = new Set();
  const uniqueExcluded = doNotUse.filter((t) => {
    const key = t.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const hotelsRequested = requestHotels
    ? citySpans(dayPlans, dayCount, trip?.destination || "")
        .filter((span) => dayIndexes.includes(span.days[0]))
        .map((span) => ({ dayIndex: span.days[0], city: span.city }))
    : [];
  const message = {
    mode: userMessage.mode,
    text:
      `Write days ${first + 1}–${last + 1} (dayIndex ${first}…${last}) of this ${dayCount}-day trip to ${trip.destination || trip.name}. ` +
      `Original ask: ${ask}`,
    referenceDate: userMessage.referenceDate,
    trip: {
      destination: trip.destination,
      startDate: trip.isDatesSet ? trip.startDate : null,
      endDate: trip.isDatesSet ? trip.endDate : null,
      dayCount,
    },
    hotel: hotel ? { title: hotel.title, location: hotel.location } : null,
    days: dayIndexes.map((d) => ({
      dayIndex: d,
      city: dayPlans?.[d]?.city || "",
      area: dayPlans?.[d]?.area || "",
      theme: dayPlans?.[d]?.theme || "",
      anchors: dayPlans?.[d]?.anchors || [],
    })),
    pace: pace || "balanced",
    ...(travelers ? { travelers } : {}),
    ...(userMessage.preferences ? { preferences: userMessage.preferences } : {}),
    ...(uniqueExcluded.length ? { doNotUse: uniqueExcluded.slice(0, 60) } : {}),
    ...(hotelsRequested.length ? { hotelsRequested } : {}),
    outputRequirements:
      `Return items for dayIndex ${dayIndexes.join(", ")} ONLY. Every one of those days needs ${stopsGuide}. ` +
      `Use that day's anchors. Do not use anything in doNotUse. Notes under 12 words. Valid complete JSON only.` +
      (pace === "relaxed" ? "" : ` Every day that is not arrival or departure needs a lunch and a dinner.`) +
      (hotelsRequested.length
        ? ` Also return exactly one real named hotel for each hotelsRequested entry, on that dayIndex, category hotel, with the neighborhood and coordinates. Never title a hotel "Stay in".`
        : ""),
  };
  const call = await callGemini(message, {
    responseSchema: buildDayChunkSchema(),
    systemInstruction,
    // Pinned to low. The single-call path honors GEMINI_THINKING_LEVELS_JSON so
    // medium vs low can be compared without a client-supplied thinking field.
    thinkingLevel: "low",
    maxOutputTokens: 8192,
    temperature: 0.5,
    label: `day_chunk_${first}_${last}`,
  });
  if (!call.ok || !Array.isArray(call.result?.items)) return { ok: false, items: [], hotels: [] };
  const allowed = new Set(dayIndexes);
  const items = [];
  const hotels = [];
  for (const i of call.result.items) {
    if (!Number.isInteger(i?.dayIndex) || !allowed.has(i.dayIndex)) continue;
    if (isHotelItem(i)) {
      if (!isPlaceholderStay(i.title)) hotels.push(i);
      continue;
    }
    if (isVenueStop(i)) items.push(i);
  }
  return { ok: true, items, hotels };
}

const DEFAULT_PACKING = [
  "Passport and tickets",
  "Comfortable walking shoes",
  "Phone charger and plug adapter",
  "Weather-appropriate layers",
  "Any medications",
  "Reusable water bottle",
].join("\n");
const DEFAULT_REMINDERS = [
  "Check entry requirements and passport validity",
  "Reserve the hotel and any timed-entry sights",
];

async function callSkeleton(callGemini, userMessage, dayCount, skeletonSystem, thinkingLevel) {
  return callGemini(
    { ...userMessage, outputRequirements: `days must have exactly ${dayCount} entries. Each day is a city plus 1–2 anchor venue names.` },
    {
      responseSchema: buildSkeletonSchema(),
      systemInstruction: skeletonSystem,
      thinkingLevel,
      maxOutputTokens: SKELETON_MAX_OUTPUT_TOKENS,
      temperature: 0.4,
      label: thinkingLevel === SKELETON_THINKING_LEVEL ? "skeleton" : "skeleton_retry",
    }
  );
}

/**
 * Skeleton + parallel day chunks. Resolves to a firstCall-shaped result
 * ({ ok, result, finishReason, usage, dayPlans }) or { ok:false } so the
 * caller can fall back to the single-call path.
 */
export async function runChunkedCreateTrip({
  callGemini,
  userMessage,
  dayCount,
  pace,
  travelers,
  stopsGuide,
  skeletonSystem,
  chunkSystem,
  ask,
  hasBudget,
  namedStay = "",
  log = () => {},
}) {
  let sk = await callSkeleton(callGemini, userMessage, dayCount, skeletonSystem, SKELETON_THINKING_LEVEL);
  // "minimal" is valid on Gemini 3 Flash. If a model rejects it, retry once at low
  // rather than falling all the way back to one 16k-token call.
  if (!sk.ok && (sk.status === 400 || sk.status === 422)) {
    sk = await callSkeleton(callGemini, userMessage, dayCount, skeletonSystem, "low");
  }
  const trip = sk.ok ? tripFromSkeleton(sk.result, dayCount) : null;
  if (!sk.ok || !trip) return { ok: false };
  const s = sk.result || {};
  if (s.clarificationNeeded) {
    return {
      ok: true,
      finishReason: "STOP",
      dayPlans: null,
      result: {
        intent: s.intent,
        clarificationNeeded: true,
        clarificationPrompt: s.clarificationPrompt || "",
        trip,
        items: [],
        alternatives: [],
      },
    };
  }

  const destination = trip.destination || trip.name || "";
  let skeletonBody = s;
  let dayPlans = mergeShortBases(normalizeDayPlans(s.days || s.trip?.days, dayCount, destination));
  const baseLimit = maxBases(dayCount, pace || "balanced");
  if (citySpans(dayPlans, dayCount, destination).length > baseLimit) {
    const nights = minNightsPerBase(pace || "balanced");
    const retry = await callSkeleton(
      callGemini,
      userMessage,
      dayCount,
      `${skeletonSystem}\nThe previous frame changed base too often. Use at most ${baseLimit} bases and at least ${nights} nights in each. A one-night city is a day trip from the previous base, not its own base.`,
      SKELETON_THINKING_LEVEL
    );
    const rawDays = Array.isArray(retry.result?.days) ? retry.result.days : [];
    const complete = retry.ok && rawDays.length >= dayCount && rawDays.slice(0, dayCount).every((d) => String(d?.city || "").trim());
    if (complete) {
      const retried = mergeShortBases(normalizeDayPlans(rawDays, dayCount, destination));
      const before = citySpans(dayPlans, dayCount, destination).length;
      const after = citySpans(retried, dayCount, destination).length;
      if (after < before) {
        dayPlans = retried;
        skeletonBody = retry.result || skeletonBody;
        log({ event: "skeleton_reprompt", dayCount, basesBefore: before, basesAfter: after });
      }
    }
  }
  const hotel = skeletonBody.hotel && typeof skeletonBody.hotel === "object" ? skeletonBody.hotel : null;
  const chunks = chunkDays(dayCount);
  const results = await Promise.all(
    chunks.map((dayIndexes) => {
      const others = dayPlans.map((_, i) => i).filter((i) => !dayIndexes.includes(i));
      return generateDayChunk({
        callGemini,
        userMessage,
        trip,
        hotel,
        dayPlans,
        dayIndexes,
        dayCount,
        stopsGuide,
        pace,
        travelers,
        systemInstruction: chunkSystem,
        ask,
        excludeTitles: anchorsOf(dayPlans, others),
      });
    })
  );
  // One retry for a chunk that failed outright, while there is time.
  for (let c = 0; c < chunks.length; c++) {
    if (!results[c].ok && hasBudget()) {
      const dayIndexes = chunks[c];
      const others = dayPlans.map((_, i) => i).filter((i) => !dayIndexes.includes(i));
      results[c] = await generateDayChunk({
        callGemini, userMessage, trip, hotel, dayPlans,
        dayIndexes, dayCount, stopsGuide, pace, travelers, systemInstruction: chunkSystem, ask,
        excludeTitles: anchorsOf(dayPlans, others),
      });
    }
  }
  if (results.every((r) => !r.ok)) return { ok: false };
  log({ event: "chunked_create_trip", dayCount, chunks: chunks.map((c) => c.length), failedChunks: results.filter((r) => !r.ok).length });

  const { items: stops } = dedupeStops(results.flatMap((r) => r.items || []));
  const chunkHotels = results.flatMap((r) => r.hotels || []);
  const { items: cityItems } = buildCityPlanItems({
    dayPlans,
    dayCount,
    hotel,
    namedStay,
    fallbackCity: destination,
    chunkHotels,
  });
  const packing = String(skeletonBody.packingList || "").trim() || DEFAULT_PACKING;
  const reminders = Array.isArray(skeletonBody.reminders) && skeletonBody.reminders.length
    ? skeletonBody.reminders.slice(0, 3)
    : DEFAULT_REMINDERS;
  const items = [
    ...cityItems,
    blankItem({
      kind: "checklist",
      dayIndex: 0,
      title: "Packing list",
      checklistItemsText: packing,
    }),
    ...reminders.map((text) =>
      blankItem({
        kind: "reminder",
        dayIndex: 0,
        title: String(text || ""),
      })
    ),
    ...stops,
  ].filter((i) => i.title);
  return {
    ok: true,
    finishReason: "STOP",
    dayPlans,
    result: {
      intent: skeletonBody.intent === "clarification_needed" ? "full_itinerary" : skeletonBody.intent || "full_itinerary",
      clarificationNeeded: false,
      clarificationPrompt: "",
      trip,
      items,
      alternatives: [],
    },
  };
}

/**
 * Generate only the days a finished plan left empty or under the minimum
 * (parallel chunks). Returns the new raw items (caller sanitizes + merges).
 */
export async function fillDays({
  callGemini,
  userMessage,
  trip,
  hotelTitle,
  emptyDays,
  dayCount,
  stopsGuide,
  pace,
  travelers,
  chunkSystem,
  ask,
  avoidTitles,
  dayPlans = null,
}) {
  const groups = [];
  for (let i = 0; i < emptyDays.length; i += CHUNK_DAYS) groups.push(emptyDays.slice(i, i + CHUNK_DAYS));
  const results = await Promise.all(
    groups.map((dayIndexes) => {
      const others = [];
      for (let d = 0; d < dayCount; d++) if (!dayIndexes.includes(d)) others.push(d);
      return generateDayChunk({
        callGemini,
        userMessage,
        trip,
        hotel: hotelTitle ? { title: hotelTitle, location: "" } : null,
        dayPlans,
        dayIndexes,
        dayCount,
        stopsGuide,
        pace,
        travelers,
        systemInstruction: chunkSystem,
        ask,
        avoidTitles,
        excludeTitles: anchorsOf(dayPlans, others),
        requestHotels: false,
      });
    })
  );
  return results.flatMap((r) => r.items || []);
}

export { titleSet };
