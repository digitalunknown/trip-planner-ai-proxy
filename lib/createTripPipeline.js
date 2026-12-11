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
export const CHUNK_DAYS = 4;
/** Skeleton is a city list, not a plan. minimal thinking, tiny output. */
export const SKELETON_THINKING_LEVEL = "minimal";
export const SKELETON_MAX_OUTPUT_TOKENS = 1024;
/** Five days of short notes fit well under this. A higher cap only adds tail latency. */
export const CHUNK_MAX_OUTPUT_TOKENS = 4096;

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
      // Set when this stop is a room, court, chapel, or tower inside another stop that day.
      parentSite: { type: "string" },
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
// Optional. Required plus an enum has 400'd this API before, so confidence stays out of `required`.
const COMPACT_TRIP_OPTIONAL = {
  holidayConfidence: { type: "string", enum: ["high", "low"], nullable: true },
};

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
      trip: {
        type: "object",
        properties: { ...COMPACT_TRIP_PROPERTIES, ...COMPACT_TRIP_OPTIONAL },
        required: COMPACT_TRIP_REQUIRED,
      },
      items,
    },
    required: ["intent", "clarificationNeeded", "clarificationPrompt", "trip", "items"],
  };
}

const TRAVEL_MODE_ENUM = ["ferry", "flight", "train", "drive", "bus", "walk", "transit"];

/**
 * Cities, anchors, and how you travel. No minItems: an enum combined with
 * minItems has 400'd this API ("too many states"). The mode enum is small and
 * the array has no floor, so the model has to choose and we do not guess.
 */
export function buildSkeletonSchema() {
  return {
    type: "object",
    properties: {
      tripName: { type: "string" },
      destination: { type: "string" },
      holidayStart: { type: "string", nullable: true },
      holidayEnd: { type: "string", nullable: true },
      holidayConfidence: { type: "string", enum: ["high", "low"], nullable: true },
      days: {
        type: "array",
        items: {
          type: "object",
          properties: {
            city: { type: "string" },
            anchors: { type: "array", items: { type: "string" } },
            arriveBy: { type: "string", enum: TRAVEL_MODE_ENUM, nullable: true },
            dayTrip: { type: "string", nullable: true },
            dayTripBy: { type: "string", enum: TRAVEL_MODE_ENUM, nullable: true },
          },
          required: ["city", "arriveBy", "dayTripBy"],
        },
      },
    },
    required: ["tripName", "destination", "days"],
  };
}

export function buildDayChunkSchema() {
  return {
    type: "object",
    properties: {
      items: {
        type: "array",
        description:
          "Timed stops for the requested days only. A full day has at least the stated number of stops, exactly one lunch and exactly one dinner. The hotelsRequested day has exactly one named hotel. Never a second lunch or a second dinner.",
        items: compactItemSchema(),
      },
      arrivals: {
        type: "array",
        description:
          "One entry for each requested day whose base city differs from the previous day. mode is ferry, flight, train, drive, or bus. Empty when no city changes.",
        items: {
          type: "object",
          properties: {
            dayIndex: { type: "integer" },
            mode: { type: "string" },
          },
          required: ["dayIndex", "mode"],
        },
      },
    },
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

/**
 * How many bases a trip of this length should stay under.
 * Base changes stay at or under one per four days. Pace can ask for fewer,
 * never for more. An explicit day-by-day city list is allowed to exceed this.
 */
export function maxBases(dayCount, pace) {
  const n = Math.max(1, Math.floor(Number(dayCount) || 1));
  const byPace = Math.max(1, Math.ceil(n / minNightsPerBase(pace)));
  const byLength = Math.max(1, Math.floor(n / 4) + 1);
  return Math.min(byPace, byLength);
}

export function buildSkeletonSystemPrompt({ dayCount, pace = "balanced", holidayPhrase = "", roadTrip = false, oneNightBases = false, cityStays = null } = {}) {
  const nights = minNightsPerBase(pace);
  const changes = Math.max(0, Math.floor(Number(dayCount) / 4) || 0);
  const assigned = cityStays?.stays?.length >= 2
    ? `The user assigned these stays, in order: ${cityStays.stays.map((stay) => `${stay.nights} day(s) in ${stay.city}`).join(", ")}. Use exactly that city on those days, each with its own base. A one-night base is correct when they asked for one day there.`
    : "";
  const stayRule = roadTrip
    ? "The user asked for a road trip, so a new base each night is fine and arriveBy is drive."
    : oneNightBases
      ? `Island hops travel by ferry (a boat), not drive. Do not make more than ${changes} base changes unless the user named a different island for each day.`
      : `Do not make more than ${changes} base changes. Never use a one-night base unless the user gave each city its own day. Two nights is the shortest stay otherwise. A place you would leave the next morning is a day trip from the previous base, not its own base.`;
  const holidayRule = holidayPhrase
    ? `the user named "${holidayPhrase}". Set both to its next occurrence as YYYY-MM-DD (include the year), covering this ${dayCount}-day trip. Set holidayConfidence to "high" when you know those civil dates, including a school break or a lunar festival. Use "low" and null dates only when you would be guessing the calendar.`
    : "null, and holidayConfidence null, unless the user named a specific holiday and did not already give dates. If you know the next occurrence, set both dates with the year and holidayConfidence high. If you would be guessing, set holidayConfidence low and both dates null.";
  return `You frame a trip in one small JSON object. Another step writes each day's stops from your frame.

- tripName: a short title. destination: the place the user named (a city, region, park, or country). If they named several, destination is the first and the others are later bases.
- days: EXACTLY ${dayCount} objects, in order, one per day.
- city: the base city slept in that night. A city is a locality with streets and coordinates, never a country, a region, a continent, or a phrase copied from the user's sentence. This is a ${pace} trip: stay at least ${nights} nights in a base before moving (longer when the pace is relaxed), unless the user stated how many days to spend in each city. ${stayRule} ${assigned} A one-city trip uses that city every day. Every city the user named is a base. Do not drop one. When the user gives a day count per city, assign exactly those days, even if that is a single night, each with its own hotel.
- anchors: 1 or 2 real venue names that day must include. No descriptions, no hotels, no meals. Each anchor is in that day's city, or in dayTrip when you set one.
- arriveBy: required on every day. When the base city changes, you must set how you arrive: ferry, flight, train, drive, bus, walk, or transit. null is invalid on a city change. You know the geography. A water crossing is ferry or flight, never drive and never train. A place with no railway is drive or bus, never train. When the base city does not change, arriveBy is null.
- dayTrip: the other city, only when an anchor is there and the one-way journey is under about 150 km (about 2 hours each way). dayTripBy is required on every day: walk, transit, drive, bus, train, ferry, or flight when dayTrip is set, otherwise null. Ferry is the boat. If the journey is farther than about 150 km, do not day-trip it: make it the next base or drop the anchor. When the whole day is in the base city, dayTrip is null. Do not set dayTrip for a meal, a coffee stop, or the hotel.
- holidayStart and holidayEnd: ${holidayRule}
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
- Hit each day's requirements exactly. A full day (every day except the first and the last) has exactly one lunch and exactly one dinner. Both are category restaurant, never nightlife, never bar. Nightlife is only a bar or club and is a separate stop after dinner. Never two lunches and never two dinners. A day that changes city in the middle of the trip is a full day. A missing full-day meal forces another slow request, so include both the first time.
- Every stop is in that day's city. A dayTrip city is allowed only when the one-way distance is under about 150 km. Do not place a stop in any other city, and do not put a later day's sights in a city you already left.
- Times on a day do not overlap.
- parentSite: when this stop is a part of another stop on the same day (a room, court, chapel, tower, gardens, or grounds inside a larger site), set parentSite to that site's title. Otherwise leave parentSite empty. Never set it on a meal. Do not also list the same place as a second stop under another activity (a beach and a swim at one reef are one stop).
- When hotelsRequested is present, that dayIndex gets exactly one real named hotel. Never add a hotel on a later day of the same stay, and never on the day you leave.

${humanDayRules}`;
}

const TRAVEL_TITLE = /^(?:train|bus|drive|flight|ferry|travel|walk|transit)\s+to\b/i;

/** A city-change leg. Ground legs are activities; long-haul is kind flight. */
export function isTravelItem(item) {
  if (!item) return false;
  if (item.kind === "flight") return true;
  if (TRAVEL_TITLE.test(String(item.title || ""))) return true;
  return String(item.category || "").toLowerCase() === "transport";
}

/** Last-resort stay the model used to emit instead of a property name. */
export function isPlaceholderStay(title) {
  const name = String(title || "").trim();
  if (/^stay in\b/i.test(name)) return true;
  return /^(?:undetermined|unknown|unspecified|tbd|tba|placeholder|n\/a|none)$/i.test(name);
}

/** A destination the model invented because the ask named no place. */
export function isPlaceholderDestination(name) {
  return /^(?:undetermined|unknown|unspecified|not\s+specified|n\/a|na|none|null|tbd|tba|placeholder|somewhere|anywhere|the\s+destination)$/i.test(
    String(name || "").trim()
  );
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
 * A cathedral and the square of the same name are one landmark, in any
 * language. Two cathedrals whose locations name different places are not:
 * leftover names must agree, and conflicting locations block the match.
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
      // A meal that names the site ("Dinner by the …") is not that site.
      if (isMealish(item) || isMealish(v.item)) return false;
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
  const withoutParts = dropContainedSameDay(kept, droppedDays);
  return { items: withoutParts, droppedDays: [...new Set(droppedDays)] };
}

// ~1km. A site and its grounds sit further apart than a room inside the building.
const CONTAINED_MILES = 1000 / 1609.344;
// One extra word of this kind is a sibling venue ("Bay" / "Bay Museum"), not a part of it.
const VENUE_TYPE_WORD = new Set([
  "museum", "gallery", "hotel", "market", "park", "church", "cathedral", "palace",
  "castle", "basilica", "abbey", "temple", "chapel", "beach", "mosque",
  "synagogue", "monument", "bridge", "station", "library", "aquarium", "zoo",
]);
// Words that name an activity at a place, or the grounds of a place, rather than a second venue.
const ACTIVITY_WORD = new Set([
  "beach", "beaches", "snorkel", "snorkeling", "snorkelling", "swim", "swimming",
  "tour", "tours", "walk", "hike", "hiking", "visit", "dive", "diving",
  "kayak", "kayaking", "cruise", "viewing", "viewpoint",
  "garden", "gardens", "grounds", "courtyard", "terrace",
]);

function wholePhrase(haystack, needle) {
  if (!needle || !haystack || haystack === needle) return false;
  return ` ${haystack} `.includes(` ${needle} `);
}

function isMealish(item) {
  if (isDinnerItem(item)) return true;
  if (/\b(?:lunch|brunch|breakfast|supper)\b/i.test(`${item?.title || ""} ${item?.notes || ""}`)) return true;
  const cat = String(item?.category || "").toLowerCase();
  return cat === "restaurant" || cat === "cafe" || cat === "bar" || cat === "nightlife";
}

/** The longer name is a part of the shorter one: "North Tower" inside "Old Castle North Tower". */
function embedsAsPart(childName, parentName) {
  if (!wholePhrase(childName, parentName)) return false;
  const extra = childName.replace(parentName, " ").replace(/\s+/g, " ").trim();
  if (!extra) return false;
  const words = extra.split(" ").filter(Boolean);
  if (words.length === 1 && VENUE_TYPE_WORD.has(words[0])) return false;
  return true;
}

function namedByParentSite(child, parent) {
  const site = normalizeVenueName(child?.parentSite);
  const title = normalizeVenueName(parent?.title);
  if (!site || !title) return false;
  return site === title || wholePhrase(title, site) || wholePhrase(site, title);
}

function withinContainment(a, b) {
  const miles = milesApart(a, b);
  return miles != null && miles <= CONTAINED_MILES;
}

function activityCore(name) {
  return String(name || "")
    .split(" ")
    .filter((word) => word && !ACTIVITY_WORD.has(word) && !VENUE_TYPE_WORD.has(word))
    .join(" ");
}

/** "Reef Beach" and "Reef Snorkel" are the same place said as two activities. */
function sameActivityPlace(a, b) {
  const left = activityCore(a);
  const right = activityCore(b);
  return left.length >= 4 && left === right;
}

/**
 * Same day, within about 1km, and one stop is a part of the other or the same
 * place under another activity word. Meals are kept. Nothing here is a list of sites.
 */
function dropContainedSameDay(items, droppedDays) {
  const drop = new Set();
  for (let i = 0; i < items.length; i++) {
    if (!isVenueStop(items[i]) || isMealish(items[i])) continue;
    for (let j = i + 1; j < items.length; j++) {
      if (!isVenueStop(items[j]) || isMealish(items[j])) continue;
      if (items[i].dayIndex !== items[j].dayIndex) continue;
      if (!withinContainment(items[i], items[j])) continue;
      const ni = normalizeVenueName(items[i].title);
      const nj = normalizeVenueName(items[j].title);
      const related =
        namedByParentSite(items[j], items[i]) ||
        namedByParentSite(items[i], items[j]) ||
        embedsAsPart(nj, ni) ||
        embedsAsPart(ni, nj) ||
        sameActivityPlace(ni, nj);
      if (!related) continue;
      drop.add(embedsAsPart(ni, nj) || namedByParentSite(items[i], items[j]) ? i : j);
    }
  }
  if (!drop.size) return items;
  for (const idx of drop) {
    if (Number.isInteger(items[idx].dayIndex)) droppedDays.push(items[idx].dayIndex);
  }
  return items.filter((_, idx) => !drop.has(idx));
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

function mentionsCity(text, city) {
  const key = normalizeCityKey(city);
  if (!key || key.length < 3) return false;
  // Keep the part after a comma. Hotel addresses are "street, city", and the
  // city key itself drops that part so two spellings of one city still match.
  const hay = ` ${String(text || "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()} `;
  return hay.includes(` ${key} `);
}

export function normalizeCityKey(city) {
  return String(city || "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .split(",")[0]
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(?:the|city|of|historic|downtown|centre|center|old\s+town)\b/g, " ")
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

const TRAVEL_MODES = new Set(["ferry", "flight", "train", "drive", "bus", "walk", "transit", "travel"]);
const MODE_WORD = {
  drive: "Drive", bus: "Bus", train: "Train", ferry: "Ferry", flight: "Flight",
  walk: "Walk", transit: "Transit", travel: "Travel",
};
/** Under about 1km is not a leg. Walking distance is the next band. */
const MIN_LEG_MILES = 0.62;
const WALK_MAX_MILES = 1.5;
const TRANSIT_MAX_MILES = 15;
/** About 150 km. Farther than this is not a day trip. */
const MAX_DAY_TRIP_MILES = 93;
/** About 50 km. A day trip at least this far needs an outbound and a return. */
const DAY_TRIP_LEG_MILES = 50 / 1.609344;

export function normalizeTravelMode(value) {
  const m = String(value || "").trim().toLowerCase();
  if (m === "car") return "drive";
  if (m === "boat" || m === "ship") return "ferry";
  if (m === "plane") return "flight";
  return TRAVEL_MODES.has(m) ? m : "";
}

/**
 * The skeleton's mode wins. A day-trip hop with no mode still needs one:
 * walk, transit, or drive from the distance. A city change with no mode stays
 * neutral rather than guessing ferry versus drive. No mode and no distance
 * on a day trip is not a leg.
 */
function resolveTravelMode(requested, miles, purpose) {
  const mode = normalizeTravelMode(requested);
  if (mode && mode !== "travel") return mode;
  if (purpose !== "dayTrip" || miles == null) return purpose === "dayTrip" ? (mode === "travel" ? "travel" : "") : "travel";
  if (miles <= WALK_MAX_MILES) return "walk";
  if (miles <= TRANSIT_MAX_MILES) return "transit";
  return "drive";
}

function minutesForMode(mode, miles) {
  if (miles == null) {
    if (mode === "flight") return 150;
    if (mode === "ferry") return 90;
    if (mode === "travel" || mode === "train") return 120;
    return 90;
  }
  if (mode === "flight") return Math.min(480, Math.max(150, Math.round((miles / 480) * 60) + 150));
  if (mode === "ferry") return Math.min(480, Math.max(45, Math.round((miles / 22) * 60) + 40));
  if (mode === "train") return Math.min(360, Math.max(45, Math.round((miles / 65) * 60) + 35));
  if (mode === "bus") return Math.min(360, Math.max(40, Math.round((miles / 40) * 60) + 20));
  if (mode === "walk") return Math.min(90, Math.max(10, Math.round(((miles ?? 1) / 3) * 60)));
  if (mode === "transit") return Math.min(150, Math.max(15, Math.round(((miles ?? 3) / 15) * 60) + 10));
  if (mode === "travel") return Math.min(360, Math.max(45, Math.round((miles / 45) * 60) + 15));
  return Math.min(360, Math.max(30, Math.round((miles / 28) * 60) + 10));
}

/**
 * Duration from the haversine between the two places, using the skeleton mode
 * when it named one. Missing coordinates are not 0 miles (Number(null) === 0).
 */
export function planTravelLeg(fromCity, toCity, fromCoord, toCoord, options = {}) {
  const miles = milesApart(
    { latitude: fromCoord?.latitude, longitude: fromCoord?.longitude },
    { latitude: toCoord?.latitude, longitude: toCoord?.longitude }
  );
  const purpose = options.purpose === "dayTrip" ? "dayTrip" : "cityChange";
  // A pin pair under ~1km is the same place. A day trip with no pins is not a leg:
  // distance is what decides that the hop is far enough to need one.
  if (miles != null && miles < MIN_LEG_MILES) return null;
  if (purpose === "dayTrip" && miles == null) return null;
  // A sight farther than about 150 km is a base change or it is dropped.
  // Distance must not turn that into a daily drive. A ferry or flight the
  // model named is still that mode.
  if (purpose === "dayTrip" && miles != null && miles > MAX_DAY_TRIP_MILES) {
    const explicit = normalizeTravelMode(options.mode);
    if (explicit !== "ferry" && explicit !== "flight") return null;
  }
  const mode = resolveTravelMode(options.mode, miles, purpose);
  if (!mode) return null;
  const minutes = minutesForMode(mode, miles);
  const start = 8 * 60;
  return {
    mode,
    minutes,
    miles,
    title: `${MODE_WORD[mode] || "Travel"} to ${toCity}`,
    startTime: formatClock(start),
    endTime: formatClock(start + minutes),
    kind: mode === "flight" ? "flight" : "activity",
    // "other" is a PlaceType the app draws (map-pin). "transport" is not.
    category: mode === "flight" ? "" : "other",
  };
}

function travelFields(leg, dayIndex, fromCity, toCity) {
  const flight = leg.kind === "flight";
  const milesNote = leg.miles != null ? `About ${Math.round(leg.miles)} miles by ${leg.mode}.` : `Estimated ${leg.mode}.`;
  const longNote = leg.minutes > 120 && leg.purpose === "dayTrip" ? " Long for a day trip." : "";
  return blankItem({
    kind: leg.kind,
    category: leg.category,
    dayIndex,
    title: leg.title,
    // The flight card reads flightFromCode → flightToCode. A single
    // "City to City" string in either field renders as the route.
    location: flight ? "" : `${fromCity} to ${toCity}`,
    notes: `${milesNote}${longNote}`,
    startTime: leg.startTime,
    endTime: leg.endTime,
    flightFromCode: flight ? fromCity : "",
    flightToCode: flight ? toCity : "",
  });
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
export function buildCityPlanItems({ dayPlans, dayCount, hotel, namedStay, fallbackCity, chunkHotels, modeHint = "" }) {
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
      const arriveBy = dayPlans?.[span.days[0]]?.arriveBy || modeHint;
      const leg = planTravelLeg(prev.city, span.city, prevStay, stay, { mode: arriveBy });
      if (leg) items.push(travelFields(leg, span.days[0], prev.city, span.city));
    }
    prevStay = stay;
  });
  return { spans, items };
}

/**
 * Fold a one-night base into a neighboring base. Anchors stay on that day, so
 * the sight becomes a day trip. A one-night arrival folds forward into the next
 * base. A one-night return to the city the trip started in is kept. A two-night
 * stay is kept. A road trip keeps its one-night bases.
 */
export function mergeShortBases(dayPlans, options = {}) {
  const plans = (Array.isArray(dayPlans) ? dayPlans : []).map((d) => ({
    ...d,
    anchors: [...(d?.anchors || [])],
  }));
  if (options.keepOneNights || plans.length < 2) return plans;
  let guard = 0;
  while (guard++ < plans.length) {
    const spans = citySpans(plans, plans.length, "");
    if (spans.length <= 1) break;
    const idx = spans.findIndex((span, i) => {
      if (span.days.length !== 1) return false;
      if (i === 0) return spans.length > 1;
      if (i === spans.length - 1 && span.key === spans[0].key) return false;
      return true;
    });
    if (idx < 0) break;
    const forward = idx === 0;
    const neighbor = forward ? spans[1] : spans[idx - 1];
    for (const d of spans[idx].days) {
      const prev = plans[d];
      // The sight stays, as a day trip from the base we just folded it into.
      plans[d] = {
        ...prev,
        city: neighbor.city,
        dayTrip: prev.dayTrip || prev.city,
        dayTripBy: prev.dayTripBy || prev.arriveBy || "",
        arriveBy: forward ? prev.arriveBy : "",
      };
    }
  }
  return plans;
}

/**
 * After one-night folding, merge the shortest remaining base into its neighbor
 * until the trip is under the base cap. This replaces a second skeleton call.
 */
export function collapseToBaseLimit(dayPlans, limit, options = {}) {
  const plans = mergeShortBases(dayPlans, options);
  if (options.keepOneNights) return plans;
  const cap = Math.max(1, Math.floor(Number(limit) || 1));
  let guard = 0;
  while (guard++ < plans.length) {
    const spans = citySpans(plans, plans.length, "");
    if (spans.length <= cap) break;
    let idx = 0;
    let best = Infinity;
    spans.forEach((span, i) => {
      if (span.days.length < best) {
        best = span.days.length;
        idx = i;
      }
    });
    const neighbor = idx === 0 ? spans[1] : spans[idx - 1];
    if (!neighbor) break;
    for (const d of spans[idx].days) {
      const prev = plans[d];
      const same = normalizeCityKey(prev.city) === neighbor.key;
      plans[d] = {
        ...prev,
        city: neighbor.city,
        dayTrip: prev.dayTrip || (same ? "" : prev.city),
        dayTripBy: prev.dayTripBy || prev.arriveBy || "",
        arriveBy: idx === 0 ? prev.arriveBy : "",
      };
    }
  }
  return plans;
}

function itemDuration(item, fallback = 90) {
  const start = parseClockMinutes(item?.startTime);
  const end = parseClockMinutes(item?.endTime);
  if (start != null && end != null && end > start) return end - start;
  return fallback;
}

function placeAfter(item, cursor, fallbackDur = 90) {
  const start = parseClockMinutes(item.startTime);
  const dur = itemDuration(item, fallbackDur);
  if (start == null || start < cursor) {
    item.startTime = formatClock(cursor);
    item.endTime = formatClock(cursor + dur);
    return cursor + dur + 15;
  }
  const end = parseClockMinutes(item.endTime);
  return Math.max(cursor, (end != null && end > start ? end : start + dur) + 15);
}

function isDinnerItem(item) {
  if (!item || item.kind !== "activity" || isTravelItem(item)) return false;
  const text = `${item.title || ""} ${item.notes || ""}`;
  if (/\b(?:dinner|supper)\b/i.test(text)) return true;
  const start = parseClockMinutes(item.startTime);
  if (start == null) return false;
  const cat = String(item.category || "").toLowerCase();
  // A bar or club is not a dinner. Nightlife mislabeled as the meal is repaired separately.
  if (cat === "nightlife" || cat === "bar") return false;
  return (cat === "restaurant" || cat === "cafe") && start >= 17 * 60 + 30;
}

/**
 * Put the morning leg first and move that day's venue stops to after it.
 * A day trip has a return leg: sights sit between the two, dinner after the return.
 * Layout does not put a kind "flight" on the stop timeline, so this runs first.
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
    const legs = dayItems
      .filter((item) => isTravelItem(item))
      .sort((a, b) => (parseClockMinutes(a.startTime) ?? 0) - (parseClockMinutes(b.startTime) ?? 0));
    if (!legs.length) continue;
    const outbound = legs[0];
    const outEnd = parseClockMinutes(outbound.endTime);
    if (outEnd == null) continue;
    const inbound = legs.length >= 2 ? legs[1] : null;
    const venues = dayItems.filter((item) => isVenueStop(item));
    const daytime = inbound ? venues.filter((item) => !isDinnerItem(item)) : venues;
    const timed = daytime
      .filter((item) => parseClockMinutes(item.startTime) != null)
      .sort((a, b) => parseClockMinutes(a.startTime) - parseClockMinutes(b.startTime));
    const untimed = daytime.filter((item) => parseClockMinutes(item.startTime) == null);
    let cursor = outEnd + 15;
    for (const item of timed) cursor = placeAfter(item, cursor);
    if (outbound.kind === "flight" || inbound) {
      for (const item of untimed) cursor = placeAfter(item, cursor);
    }
    if (!inbound) continue;
    const backDur = itemDuration(inbound, itemDuration(outbound, 90));
    inbound.startTime = formatClock(cursor);
    inbound.endTime = formatClock(cursor + backDur);
    cursor += backDur + 15;
    const dinners = venues
      .filter((item) => isDinnerItem(item))
      .sort((a, b) => (parseClockMinutes(a.startTime) ?? 24 * 60) - (parseClockMinutes(b.startTime) ?? 24 * 60));
    for (const dinner of dinners) cursor = placeAfter(dinner, cursor, 90);
  }
  return list;
}

function isLocalErrand(item) {
  if (!item || isHotelItem(item)) return true;
  const cat = String(item.category || "").toLowerCase();
  const text = `${item.title || ""} ${item.notes || ""}`;
  if (/\b(?:coffee|cafe|café|breakfast|brunch|lunch|dinner|supper)\b/i.test(text)) return true;
  return cat === "cafe" || cat === "restaurant";
}

const BROAD_PLACE = new Set([
  "country", "countries", "region", "regions", "continent", "coast", "coasts",
  "island", "islands", "beach", "beaches", "area", "areas", "province", "state",
  "district", "territory", "asia", "europe", "africa", "america", "oceania", "antarctica",
]);

/** A locality name, not an activity, a meal, or a continent. */
function placeLikeCity(name) {
  const raw = String(name || "").trim();
  if (!raw || raw.length > 48) return false;
  const words = raw.split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 3) return false;
  if (words.some((word) => BROAD_PLACE.has(word.toLowerCase()))) return false;
  if (words.every((word) => ACTIVITY_WORD.has(word.toLowerCase()))) return false;
  if (/^(?:coffee|cafe|café|breakfast|brunch|lunch|dinner|supper|hotel|the sights|the hotel|the base)$/i.test(raw)) return false;
  return true;
}

const VENUE_HINT = /\b(?:hotel|inn|museum|cafe|café|restaurant|bar|market|park|temple|palace|station|road|street|avenue)\b/i;

/** City from an address. "1 Road, Tokyo, Japan" yields Tokyo, not the country. */
function localityOf(item, skeletonCities = []) {
  const parts = String(item?.location || "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part && !/\d/.test(part));
  const likes = parts.filter((part) => placeLikeCity(part));
  if (!likes.length) return "";
  const isSkeleton = (part) => skeletonCities.some((city) => normalizeCityKey(city) === normalizeCityKey(part));
  if (likes.length >= 2) {
    const specific = likes[likes.length - 2];
    const broad = likes[likes.length - 1];
    if (isSkeleton(specific)) return specific;
    // The skeleton city is the trailing country or region. The address's
    // earlier locality is the city the pin actually sits in.
    if (isSkeleton(broad) && placeLikeCity(specific) && !VENUE_HINT.test(specific)) return specific;
    if (isSkeleton(broad)) return broad;
    if (!VENUE_HINT.test(specific)) return specific;
    return broad;
  }
  return likes.find((part) => isSkeleton(part)) || likes[0];
}

function namesForeignBase(hotel, city, plans) {
  const blob = `${hotel?.location || ""} ${hotel?.title || ""}`;
  return (Array.isArray(plans) ? plans : []).some((plan) => {
    const name = String(plan?.city || "").trim();
    if (!name || normalizeCityKey(name) === normalizeCityKey(city)) return false;
    return mentionsCity(blob, name);
  });
}

/**
 * The hotel that actually belongs to this day's base.
 * A later city's day is not measured against the previous city's hotel.
 */
function hotelForDay(hotels, spans, day, city) {
  const span = spans.find((entry) => entry.days.includes(day));
  const idx = span ? spans.indexOf(span) : -1;
  const ownBase = idx > 0 && spans[idx - 1].key !== span.key;
  const pool = ownBase
    ? hotels.filter((hotel) => span.days.includes(hotel.dayIndex ?? 0))
    : hotels.filter((hotel) => (hotel.dayIndex ?? 0) <= day);
  if (ownBase && !pool.length) return null;
  const named = [...pool].reverse().find((hotel) => city && mentionsCity(`${hotel.location || ""} ${hotel.title || ""}`, city));
  if (named) return named;
  if (ownBase) return pool[0] || null;
  const latest = pool[pool.length - 1];
  if (!latest || namesForeignBase(latest, city, spans)) return null;
  return latest;
}

/**
 * Outbound and return when a day's sights are in another city.
 * The model's dayTripBy is the mode. Distance is only the fallback, and only
 * under about 150 km. A meal, a coffee stop, or the hotel in the same city
 * is not a leg. Anything more than about 50 km away still gets both legs.
 * Farther than about 150 km is not a daily drive.
 */
export function addDayTripTravel(items, dayPlans, options = {}) {
  const list = (Array.isArray(items) ? items : []).map((item) => ({ ...item }));
  const plans = Array.isArray(dayPlans) ? dayPlans : [];
  const spanCount = Math.max(plans.length, ...list.map((item) => (item.dayIndex ?? 0) + 1), 0);
  const spans = plans.length ? citySpans(plans, spanCount, "") : [];
  const hotels = list.filter(isHotelItem);
  const dayIndexes = [...new Set(list.map((item) => item.dayIndex).filter((d) => Number.isInteger(d)))].sort((a, b) => a - b);
  const extra = [];
  for (const d of dayIndexes) {
    if (list.some((item) => item.dayIndex === d && isTravelItem(item))) continue;
    const plan = plans[d] || {};
    const baseCity = String(plan.city || "").trim();
    const hotel = spans.length ? hotelForDay(hotels, spans, d, baseCity) : hotels.filter((item) => (item.dayIndex ?? 0) <= d).at(-1) || null;
    const stops = list.filter((item) => item.dayIndex === d && isVenueStop(item) && !isLocalErrand(item));
    let miles = null;
    let far = null;
    if (hotel) {
      for (const stop of stops) {
        const apart = milesApart(hotel, stop);
        if (apart != null && (miles == null || apart > miles)) {
          miles = apart;
          far = stop;
        }
      }
    }
    const flagged = String(plan.dayTrip || "").trim();
    const flaggedErrand = /\b(?:coffee|cafe|café|breakfast|brunch|lunch|dinner|supper|hotel)\b/i.test(flagged) || (flagged && !placeLikeCity(flagged));
    const otherCity = flagged && !flaggedErrand && normalizeCityKey(flagged) !== normalizeCityKey(baseCity);
    const farEnough = miles != null && miles >= 15 && miles <= MAX_DAY_TRIP_MILES;
    const mustLeg = miles != null && miles >= DAY_TRIP_LEG_MILES && miles <= MAX_DAY_TRIP_MILES;
    if (flaggedErrand && !mustLeg) continue;
    if (!otherCity && !farEnough && !mustLeg) continue;
    if (miles != null && miles < MIN_LEG_MILES) continue;
    if (miles != null && miles > MAX_DAY_TRIP_MILES) {
      const explicit = normalizeTravelMode(plan.dayTripBy || options.modeHint);
      if (explicit !== "ferry" && explicit !== "flight") continue;
    }
    if (otherCity && miles != null && miles < 15 && !mustLeg) continue;
    const locality = localityOf(far, [baseCity, flagged].filter(Boolean));
    const dest = (otherCity && placeLikeCity(flagged) ? flagged : "") || (placeLikeCity(locality) ? locality : "");
    if (!dest) continue;
    const home = baseCity || "the base";
    const mode = plan.dayTripBy || options.modeHint;
    const outbound = planTravelLeg(home, dest, hotel, far, { mode, purpose: "dayTrip" });
    const back = planTravelLeg(dest, home, far, hotel, { mode, purpose: "dayTrip" });
    if (!outbound || !back) continue;
    outbound.purpose = "dayTrip";
    back.purpose = "dayTrip";
    const outStart = 8 * 60;
    extra.push(travelFields({ ...outbound, startTime: formatClock(outStart), endTime: formatClock(outStart + outbound.minutes) }, d, home, dest));
    extra.push(
      travelFields(
        { ...back, startTime: "16:00", endTime: formatClock(16 * 60 + back.minutes) },
        d,
        dest,
        home
      )
    );
  }
  return extra.length ? [...extra, ...list] : list;
}

function isLunchItem(item) {
  if (!item || item.kind !== "activity" || isTravelItem(item) || isDinnerItem(item)) return false;
  const text = `${item.title || ""} ${item.notes || ""}`;
  if (/\b(?:lunch|brunch)\b/i.test(text)) return true;
  const start = parseClockMinutes(item.startTime);
  if (start == null) return false;
  const cat = String(item.category || "").toLowerCase();
  return ["restaurant", "cafe", "bar"].includes(cat) && start >= 11 * 60 && start < 16 * 60;
}

function mealWord(item) {
  return /\b(?:lunch|brunch|dinner|supper)\b/i.test(`${item?.title || ""} ${item?.notes || ""}`);
}

/**
 * A sit-down meal is category restaurant. Nightlife is a bar or club only.
 * A dinner the model labeled nightlife is retagged. A later bar on the same
 * day is left as nightlife. An evening nightlife stop with no other dinner
 * is the dinner, so it becomes a restaurant.
 */
export function repairMealCategories(items) {
  const list = (Array.isArray(items) ? items : []).map((item) => ({ ...item }));
  for (const item of list) {
    if (!item || item.kind !== "activity" || isTravelItem(item) || isHotelItem(item)) continue;
    if (mealWord(item)) item.category = "restaurant";
  }
  const byDay = new Map();
  for (const item of list) {
    const day = Number.isInteger(item?.dayIndex) ? item.dayIndex : 0;
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(item);
  }
  for (const dayItems of byDay.values()) {
    const hasDinner = dayItems.some((item) => {
      if (String(item.category || "").toLowerCase() !== "restaurant") return false;
      if (mealWord(item) && /\b(?:dinner|supper)\b/i.test(`${item.title || ""} ${item.notes || ""}`)) return true;
      const start = parseClockMinutes(item.startTime);
      return start != null && start >= 17 * 60 + 30;
    });
    if (hasDinner) continue;
    const standIn = dayItems.find((item) => {
      const cat = String(item.category || "").toLowerCase();
      const start = parseClockMinutes(item.startTime);
      return (cat === "nightlife" || cat === "bar" || cat === "cafe") && start != null && start >= 17 * 60 + 30 && start < 21 * 60 + 30;
    });
    if (standIn) standIn.category = "restaurant";
  }
  return list;
}

/** Keep a single dinner per day. A second dinner is dropped, not repaired. */
export function dropExtraDinners(items) {
  return dropExtraMeal(items, isDinnerItem);
}

/** Keep a single lunch per day. A second lunch is dropped, not repaired. */
export function dropExtraLunches(items) {
  return dropExtraMeal(items, isLunchItem);
}

function dropExtraMeal(items, isMeal) {
  const seen = new Set();
  const kept = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!isMeal(item)) {
      kept.push(item);
      continue;
    }
    const day = Number.isInteger(item.dayIndex) ? item.dayIndex : 0;
    if (seen.has(day)) continue;
    seen.add(day);
    kept.push(item);
  }
  return kept;
}

/**
 * A hotel belongs on the first night of a stay. One added on a later day of
 * that stay (the morning you leave) is dropped. A new city on the last night
 * still has its hotel, because that day is the start of the stay.
 */
export function dropStrayHotels(items, dayPlans, dayCount) {
  const list = Array.isArray(items) ? items : [];
  const n = Math.max(0, Math.floor(Number(dayCount) || 0));
  if (n <= 1) return list;
  const spans = Array.isArray(dayPlans) && dayPlans.length ? citySpans(dayPlans, n, "") : null;
  const starts = spans ? new Set(spans.map((span) => span.days[0])) : null;
  const earlierHotel = list.some(
    (item) => isHotelItem(item) && (Number.isInteger(item.dayIndex) ? item.dayIndex : 0) < n - 1
  );
  let kept = list.filter((item) => {
    if (!isHotelItem(item)) return true;
    const d = Number.isInteger(item.dayIndex) ? item.dayIndex : 0;
    if (starts) return starts.has(d);
    if (d === n - 1 && earlierHotel) return false;
    return true;
  });
  // A placeholder on the first night of a stay must not hide the real hotel
  // that landed on a later day of the same stay. Dropping that real hotel
  // and then discarding the placeholder leaves the trip with no stay.
  if (spans) {
    for (const span of spans) {
      const start = span.days[0];
      const onStart = kept.filter((item) => isHotelItem(item) && (item.dayIndex ?? 0) === start);
      if (onStart.some((item) => !isPlaceholderStay(item.title))) continue;
      const named = list.find(
        (item) =>
          isHotelItem(item) &&
          !isPlaceholderStay(item.title) &&
          span.days.includes(item.dayIndex ?? 0)
      );
      if (!named) continue;
      kept = kept.filter((item) => !(isHotelItem(item) && (item.dayIndex ?? 0) === start));
      kept.push({ ...named, dayIndex: start });
    }
  }
  if (n > 1 && !kept.some((item) => isHotelItem(item) && !isPlaceholderStay(item.title))) {
    const named = list.find((item) => isHotelItem(item) && !isPlaceholderStay(item.title));
    if (named) kept = [...kept, { ...named, dayIndex: 0 }];
  }
  return kept;
}

/**
 * Fill a city-change day the skeleton left blank. A mode the skeleton already
 * chose is kept. "travel" is not a mode the model is allowed to return.
 */
export function applyArrivalModes(dayPlans, arrivals) {
  const plans = (Array.isArray(dayPlans) ? dayPlans : []).map((day) => ({ ...day }));
  for (const arrival of Array.isArray(arrivals) ? arrivals : []) {
    const day = arrival?.dayIndex;
    const mode = normalizeTravelMode(arrival?.mode);
    if (!Number.isInteger(day) || !plans[day] || !mode || mode === "travel") continue;
    if (!plans[day].arriveBy) plans[day].arriveBy = mode;
  }
  return plans;
}

function keptEveningMeal(item, schedule) {
  const text = `${item?.title || ""} ${item?.notes || ""}`;
  if (/\b(?:dinner|supper)\b/i.test(text)) return true;
  if (schedule?.allowLunch && /\b(?:lunch|brunch)\b/i.test(text)) return true;
  if (schedule?.allowBreakfast && /\b(?:breakfast|brunch|coffee)\b/i.test(text)) return true;
  const cat = String(item?.category || "").toLowerCase();
  const start = parseClockMinutes(item?.startTime);
  return cat === "restaurant" && start != null && start >= 17 * 60;
}

/**
 * Enforce the ask's window. Evenings-only drops anything before 17:00 except
 * a meal the user named and the travel leg that gets them there. Nightlife
 * is a bar or club after dinner, never the dinner itself. A quiet ask drops
 * nightlife. Does not invent a venue.
 */
export function applyScheduleConstraints(items, schedule) {
  if (!schedule || (schedule.window !== "evenings" && schedule.window !== "daytime" && !schedule.nightlife && !schedule.noNightlife)) {
    return items;
  }
  let list = (Array.isArray(items) ? items : []).map((item) => ({ ...item }));
  if (schedule.noNightlife) {
    list = list.filter((item) => {
      const cat = String(item?.category || "").toLowerCase();
      if (cat === "nightlife") return false;
      const text = `${item?.title || ""} ${item?.notes || ""}`;
      if (cat === "bar" && !/\b(?:lunch|brunch|dinner|supper)\b/i.test(text)) return false;
      return true;
    });
  }
  if (schedule.window === "evenings") {
    list = list.filter((item) => {
      if (!isVenueStop(item)) return true;
      if (keptEveningMeal(item, schedule)) return true;
      const start = parseClockMinutes(item.startTime);
      return start != null && start >= 17 * 60;
    });
  } else if (schedule.window === "daytime") {
    for (const item of list) {
      if (!isVenueStop(item)) continue;
      const start = parseClockMinutes(item.startTime);
      const dur = itemDuration(item, 90);
      if (start != null && start >= 17 * 60) {
        item.startTime = "16:00";
        item.endTime = formatClock(16 * 60 + Math.min(dur, 60));
      } else if (start != null && start < 9 * 60) {
        item.startTime = "09:00";
        item.endTime = formatClock(9 * 60 + dur);
      }
    }
  }
  if (schedule.nightlife && !schedule.noNightlife && schedule.window !== "daytime") {
    const byDay = new Map();
    for (const item of list) {
      const day = Number.isInteger(item.dayIndex) ? item.dayIndex : 0;
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(item);
    }
    for (const dayItems of byDay.values()) {
      const nights = dayItems.filter((item) => {
        if (keptEveningMeal(item, schedule) && /\b(?:dinner|supper)\b/i.test(`${item.title || ""} ${item.notes || ""}`)) return false;
        const cat = String(item.category || "").toLowerCase();
        const text = `${item.title || ""} ${item.notes || ""}`;
        return cat === "nightlife" || cat === "bar" || /\b(?:bar|club|pub|nightlife)\b/i.test(text);
      });
      for (const night of nights) {
        if (String(night.category || "").toLowerCase() !== "restaurant") night.category = "nightlife";
        const start = parseClockMinutes(night.startTime);
        if (start == null || start < 21 * 60) {
          const dur = itemDuration(night, 90);
          night.startTime = "21:00";
          night.endTime = formatClock(21 * 60 + dur);
        }
      }
    }
  }
  return list;
}

/**
 * A hotel whose next hotel is the following day is a one-night base. On a
 * trip of 6+ days that is not a road trip, fold it into the neighboring stay.
 * The first night of the trip stays on day 0. A last-night return to the
 * first city is kept.
 */
export function dropOneNightHotels(items, dayCount, options = {}) {
  const n = Math.max(0, Math.floor(Number(dayCount) || 0));
  if (options.keepOneNights || n < 6) return items;
  let list = (Array.isArray(items) ? items : []).map((item) => ({ ...item }));
  const cityOf = (hotel) => normalizeCityKey(`${hotel?.location || ""} ${hotel?.title || ""}`);
  let guard = 0;
  while (guard++ < n) {
    const hotels = list
      .filter(isHotelItem)
      .sort((a, b) => (a.dayIndex ?? 0) - (b.dayIndex ?? 0));
    if (hotels.length < 2) break;
    const first = hotels[0];
    let dropped = false;
    for (let i = 0; i < hotels.length; i++) {
      const hotel = hotels[i];
      const next = hotels[i + 1];
      const end = next ? next.dayIndex ?? 0 : n;
      const nights = end - (hotel.dayIndex ?? 0);
      if (nights !== 1) continue;
      const named = hotels.filter((item) => !isPlaceholderStay(item.title));
      if (!isPlaceholderStay(hotel.title) && named.length <= 1) continue;
      if (!next && cityOf(hotel) && cityOf(hotel) === cityOf(first)) continue;
      if (i === 0 && next) {
        next.dayIndex = hotel.dayIndex ?? 0;
        list = list.filter((item) => item !== hotel);
        dropped = true;
        break;
      }
      if (i > 0) {
        list = list.filter((item) => item !== hotel);
        dropped = true;
        break;
      }
    }
    if (!dropped) break;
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
      arriveBy: normalizeTravelMode(day.arriveBy),
      dayTrip: String(day.dayTrip || "").trim(),
      dayTripBy: normalizeTravelMode(day.dayTripBy),
    });
  }
  return plans;
}

function isoDateOrNull(value) {
  const s = String(value || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

function readHolidayGuess(source) {
  return {
    start: isoDateOrNull(source?.holidayStart),
    end: isoDateOrNull(source?.holidayEnd),
    confidence: String(source?.holidayConfidence || "").toLowerCase(),
  };
}

/** High confidence and a real upcoming-sized window. Anything else is unsure. */
export function trustHolidayGuess(guess) {
  if (!guess || String(guess.confidence || "").toLowerCase() !== "high") return false;
  const start = isoDateOrNull(guess.start);
  const end = isoDateOrNull(guess.end);
  if (!start || !end || end < start) return false;
  const span = Math.round((Date.parse(`${end}T00:00:00.000Z`) - Date.parse(`${start}T00:00:00.000Z`)) / 86400000) + 1;
  return span >= 1 && span <= 30;
}

function tripFromSkeleton(s, dayCount) {
  const fromTrip = s?.trip && typeof s.trip === "object" ? s.trip : null;
  const destination = String(s?.destination || fromTrip?.destination || "").trim();
  const name = String(s?.tripName || fromTrip?.name || destination || "").trim();
  if (!destination && !name) return null;
  if (fromTrip) return { ...fromTrip, name: fromTrip.name || name, destination: fromTrip.destination || destination };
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

function minStopsForPrompt(pace, dayIndex, dayCount) {
  const floor = pace === "packed" ? 4 : pace === "relaxed" ? 2 : 3;
  const edge = dayCount > 1 && (dayIndex === 0 || dayIndex === dayCount - 1);
  return edge ? Math.min(floor, 2) : floor;
}

function dayRole(_dayPlans, dayIndex, dayCount) {
  // A city change in the middle of the trip is a full day. Only the trip's
  // first and last days are arrival or departure.
  if (dayCount > 1 && (dayIndex === 0 || dayIndex === dayCount - 1)) return "arrival or departure";
  return "full";
}

function mealLine(pace, role, schedule) {
  if (schedule?.window === "evenings") {
    const lunch = schedule.allowLunch ? "The user asked for lunch, so include one." : "No lunch.";
    return `${lunch} No coffee and no sight before 17:00. Exactly one dinner (category restaurant, 19:00-21:00). Never label the dinner nightlife. Never a second dinner.`;
  }
  if (schedule?.window === "daytime") {
    return role === "full"
      ? "Every stop is between 09:00 and 17:00. Exactly one lunch (category restaurant, 12:30-14:00). No stop after 17:00. Never two lunches."
      : "Every stop is between 09:00 and 17:00. Lunch is optional. No stop after 17:00.";
  }
  if (pace === "relaxed" || role !== "full") return "Lunch is optional. Include at most one dinner (category restaurant).";
  return "Exactly one lunch (category restaurant, 12:30-14:00) and exactly one dinner (category restaurant, 19:00-21:00). Never a second lunch and never a second dinner. Never category nightlife on a meal.";
}

function scheduleLine(schedule) {
  if (!schedule) return "";
  const bits = [];
  if (schedule.window === "evenings") bits.push(" No stop before 17:00.");
  if (schedule.window === "daytime") bits.push(" Every stop is between 09:00 and 17:00.");
  if (schedule.noNightlife) bits.push(" Do not add nightlife, bars, or clubs.");
  else if (schedule.nightlife) bits.push(" After dinner add one bar or club (category nightlife, 21:00 or later) on every day, including the last night. The dinner stays category restaurant.");
  return bits.join("");
}

/**
 * Generate the stops for `dayIndexes` (one parallel-safe call).
 * Returns { ok, items, hotels } filtered to the requested days.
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
  repair = false,
  schedule = null,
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
    days: dayIndexes.map((d) => {
      const role = dayRole(dayPlans, d, dayCount);
      const minStops = minStopsForPrompt(pace, d, dayCount);
      const wantsHotel = hotelsRequested.some((h) => h.dayIndex === d);
      const meals = mealLine(pace, role, schedule);
      const city = dayPlans?.[d]?.city || "that day's city";
      const where = dayPlans?.[d]?.dayTrip
        ? `Every stop is in ${city}, or in ${dayPlans[d].dayTrip} only if that place is under about 150 km. Do not use any other city.`
        : `Every stop is in ${city}. Do not use any other city.`;
      return {
        dayIndex: d,
        city: dayPlans?.[d]?.city || "",
        area: dayPlans?.[d]?.area || "",
        theme: dayPlans?.[d]?.theme || "",
        anchors: dayPlans?.[d]?.anchors || [],
        ...(dayPlans?.[d]?.dayTrip ? { dayTrip: dayPlans[d].dayTrip } : {}),
        requirements: `At least ${minStops} timed stops. ${meals} ${where}${scheduleLine(schedule)}${wantsHotel ? " Include exactly one named hotel (category hotel) on this dayIndex." : " Do not add a hotel."}`,
      };
    }),
    pace: pace || "balanced",
    ...(travelers ? { travelers } : {}),
    ...(userMessage.preferences ? { preferences: userMessage.preferences } : {}),
    ...(uniqueExcluded.length ? { doNotUse: uniqueExcluded.slice(0, 60) } : {}),
    ...(hotelsRequested.length ? { hotelsRequested } : {}),
    outputRequirements:
      `Return items for dayIndex ${dayIndexes.join(", ")} ONLY. Every one of those days needs ${stopsGuide}. ` +
      `Use that day's anchors. Do not use anything in doNotUse. Notes under 12 words. Valid complete JSON only.` +
      (pace === "relaxed" ? "" : ` Every day that is not the first or last day of the trip needs exactly one lunch and exactly one dinner, including a day that changes city, plus at least one sight in the destination city.`) +
      ` Also return arrivals: {dayIndex, mode} for each requested day whose city differs from the previous day. mode is ferry, flight, train, drive, or bus. Never omit the mode when the city changes. Use arrivals: [] when no city changes.` +
      (hotelsRequested.length
        ? ` Also return exactly one real named hotel for each hotelsRequested entry, on that dayIndex, category hotel, with the neighborhood and coordinates. Never title a hotel "Stay in".`
        : "") +
      (repair
        ? ` Repair only. Add the stops a day still lacks. If doNotUse already has a dinner for that day, do not add another dinner.`
        : ""),
  };
  const call = await callGemini(message, {
    responseSchema: buildDayChunkSchema(),
    systemInstruction,
    // Pinned to low. The single-call path honors GEMINI_THINKING_LEVELS_JSON so
    // medium vs low can be compared without a client-supplied thinking field.
    thinkingLevel: "low",
    maxOutputTokens: CHUNK_MAX_OUTPUT_TOKENS,
    temperature: 0.5,
    label: `day_chunk_${first}_${last}`,
  });
  if (!call.ok || !Array.isArray(call.result?.items)) return { ok: false, items: [], hotels: [], arrivals: [] };
  const allowed = new Set(dayIndexes);
  const items = [];
  const hotels = [];
  const arrivals = Array.isArray(call.result.arrivals) ? call.result.arrivals : [];
  for (const i of call.result.items) {
    if (!Number.isInteger(i?.dayIndex) || !allowed.has(i.dayIndex)) continue;
    if (isHotelItem(i)) {
      if (!isPlaceholderStay(i.title)) hotels.push(i);
      continue;
    }
    if (isVenueStop(i)) items.push(i);
  }
  return { ok: true, items, hotels, arrivals };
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

/**
 * Every city or country the user listed has to show up as a base.
 * A missing one takes at least two nights from the longest stay.
 */
export function ensureRequestedPlaces(dayPlans, places) {
  const plans = (Array.isArray(dayPlans) ? dayPlans : []).map((day) => ({
    ...day,
    anchors: [...(day?.anchors || [])],
  }));
  const wanted = [];
  const seen = new Set();
  for (const place of Array.isArray(places) ? places : []) {
    const name = String(place || "").trim();
    const key = normalizeCityKey(name);
    if (!name || !key || seen.has(key)) continue;
    seen.add(key);
    wanted.push(name);
  }
  if (wanted.length < 2 || plans.length < 4) return plans;
  const present = (name) => {
    const want = normalizeCityKey(name);
    return plans.some((day) => {
      const key = normalizeCityKey(day.city);
      return key === want || (want.length >= 3 && (key.includes(want) || want.includes(key)));
    });
  };
  for (const place of wanted) {
    if (present(place)) continue;
    const spans = citySpans(plans, plans.length, "");
    const donor = spans.slice().sort((a, b) => b.days.length - a.days.length)[0];
    if (!donor || donor.days.length < 4) break;
    const share = Math.max(2, Math.floor(plans.length / wanted.length));
    const takeCount = Math.min(share, donor.days.length - 2);
    if (takeCount < 2) break;
    const take = donor.days.slice(-takeCount);
    for (const d of take) {
      const prev = plans[d];
      plans[d] = {
        ...prev,
        city: place,
        area: place,
        dayTrip: "",
        dayTripBy: "",
        arriveBy: d === take[0] ? prev.arriveBy || "" : "",
      };
    }
  }
  return plans;
}

/**
 * A venue in another base city, or more than about 150 km from THIS day's
 * hotel, is not a stop on this day. Distance is never measured against a
 * previous city's hotel: that was dropping the sights of the city just arrived in.
 */
export function dropOffBaseStops(items, dayPlans) {
  const plans = Array.isArray(dayPlans) ? dayPlans : [];
  const list = Array.isArray(items) ? items : [];
  if (!plans.length) return list;
  const hotels = list.filter(isHotelItem);
  const spanCount = Math.max(plans.length, ...list.map((item) => (item.dayIndex ?? 0) + 1), 0);
  const spans = citySpans(plans, spanCount, "");
  return list.filter((item) => {
    if (!isVenueStop(item)) return true;
    const day = Number.isInteger(item.dayIndex) ? item.dayIndex : 0;
    const city = String(plans[day]?.city || "").trim();
    const dayTrip = String(plans[day]?.dayTrip || "").trim();
    const blob = `${item.location || ""} ${item.title || ""}`;
    const namesOtherBase = plans.some((plan) => {
      const name = String(plan?.city || "").trim();
      if (!name || normalizeCityKey(name) === normalizeCityKey(city)) return false;
      if (dayTrip && normalizeCityKey(name) === normalizeCityKey(dayTrip)) return false;
      return mentionsCity(blob, name) && !mentionsCity(blob, city);
    });
    if (namesOtherBase) return false;
    const hotel = hotelForDay(hotels, spans, day, city);
    if (!hotel) return true;
    const miles = milesApart(hotel, item);
    return !(miles != null && miles > MAX_DAY_TRIP_MILES);
  });
}

/** A base change with no leg gets one. The mode is the one already chosen, else neutral Travel. */
export function ensureBaseLegs(items, dayPlans, options = {}) {
  const plans = Array.isArray(dayPlans) ? dayPlans : [];
  const list = (Array.isArray(items) ? items : []).map((item) => ({ ...item }));
  if (plans.length < 2) return list;
  const spans = citySpans(plans, plans.length, "");
  const extra = [];
  for (let i = 1; i < spans.length; i++) {
    const day = spans[i].days[0];
    if (list.some((item) => item.dayIndex === day && isTravelItem(item))) continue;
    const mode = plans[day]?.arriveBy || options.modeHint || "";
    const leg = planTravelLeg(spans[i - 1].city, spans[i].city, null, null, { mode });
    if (leg) extra.push(travelFields(leg, day, spans[i - 1].city, spans[i].city));
  }
  return extra.length ? [...extra, ...list] : list;
}

function fitWeights(weights, total) {
  const next = weights.slice();
  const sum = next.reduce((acc, n) => acc + n, 0);
  if (sum === total) return next;
  if (sum > total) {
    let over = sum - total;
    while (over > 0) {
      let idx = 0;
      next.forEach((n, i) => {
        if (n > next[idx]) idx = i;
      });
      if (next[idx] <= 1) break;
      next[idx] -= 1;
      over -= 1;
    }
    return next;
  }
  let extra = total - sum;
  let i = 0;
  while (extra > 0) {
    next[i % next.length] += 1;
    extra -= 1;
    i += 1;
  }
  return next;
}

/**
 * Write the user's own city list onto the skeleton.
 * "1 day in A, 1 day in B" keeps a one-night base. "A, B for a week" splits the week.
 */
export function applyExplicitCityStays(dayPlans, spec) {
  const plans = (Array.isArray(dayPlans) ? dayPlans : []).map((day) => ({
    ...day,
    anchors: [...(day?.anchors || [])],
  }));
  const stays = Array.isArray(spec?.stays) ? spec.stays : [];
  if (stays.length < 2 || plans.length < 2) return plans;
  const weights = fitWeights(
    stays.map((stay) => Math.max(1, Math.floor(Number(stay.nights) || 1))),
    plans.length
  );
  let day = 0;
  stays.forEach((stay, index) => {
    const city = String(stay.city || "").trim();
    if (!city) return;
    for (let k = 0; k < weights[index] && day < plans.length; k += 1, day += 1) {
      const prev = plans[day];
      const changed = k === 0 && index > 0;
      const relabeled = normalizeCityKey(prev.city) !== normalizeCityKey(city);
      plans[day] = {
        ...prev,
        city,
        area: city,
        anchors: relabeled ? [] : prev.anchors,
        dayTrip: "",
        dayTripBy: "",
        arriveBy: changed ? prev.arriveBy || "travel" : k === 0 ? prev.arriveBy : "",
      };
    }
  });
  const last = stays[stays.length - 1];
  while (day < plans.length && last?.city) {
    plans[day] = { ...plans[day], city: last.city, area: last.city, dayTrip: "", dayTripBy: "" };
    day += 1;
  }
  return plans;
}

function legDestination(item) {
  const title = String(item?.title || "");
  const match = title.match(/^(?:train|bus|drive|flight|ferry|travel|walk|transit)\s+to\s+(.+)$/i);
  if (match) return match[1].trim();
  if (item?.kind === "flight") return String(item.flightToCode || "").trim();
  return "";
}

function skeletonCities(dayPlans) {
  const cities = [];
  for (const day of Array.isArray(dayPlans) ? dayPlans : []) {
    const city = String(day?.city || "").trim();
    if (city && placeLikeCity(city) && !cities.some((name) => normalizeCityKey(name) === normalizeCityKey(city))) {
      cities.push(city);
    }
  }
  return cities;
}

function localityForSpan(items, day, dayPlans) {
  const plans = Array.isArray(dayPlans) ? dayPlans : [];
  const spans = plans.length ? citySpans(plans, plans.length, "") : [];
  const span = spans.find((entry) => entry.days.includes(day));
  const days = new Set(span ? span.days : [day]);
  const cities = skeletonCities(plans);
  const counts = new Map();
  for (const item of items) {
    if (!days.has(item?.dayIndex ?? 0)) continue;
    if (finiteCoord(item?.latitude) == null || finiteCoord(item?.longitude) == null) continue;
    const name = localityOf(item, cities);
    if (!name) continue;
    const key = normalizeCityKey(name);
    const prev = counts.get(key);
    counts.set(key, { name, n: (prev?.n || 0) + 1 });
  }
  let best = null;
  for (const value of counts.values()) {
    if (!best || value.n > best.n) best = value;
  }
  return best?.name || "";
}

/**
 * A base-change or return leg must name a skeleton base city that is a real
 * locality. Prompt fragments, activities, and a bare country or region are
 * replaced with the city's pinned locality when the address has one.
 */
export function repairLegDestinations(items, dayPlans, ask = "") {
  const plans = Array.isArray(dayPlans) ? dayPlans : [];
  const list = (Array.isArray(items) ? items : []).map((item) => ({ ...item }));
  const cities = skeletonCities(plans);
  const askNorm = ` ${String(ask || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()} `;
  const fragment = (dest) => {
    const key = normalizeCityKey(dest);
    if (!key) return false;
    if (cities.some((city) => normalizeCityKey(city) === key)) return false;
    return askNorm.includes(` ${key} `);
  };
  for (const item of list) {
    if (!isTravelItem(item)) continue;
    const dest = legDestination(item);
    if (!dest) continue;
    const day = Number.isInteger(item.dayIndex) ? item.dayIndex : 0;
    const base = String(plans[day]?.city || "").trim();
    const dayTrip = String(plans[day]?.dayTrip || "").trim();
    const key = normalizeCityKey(dest);
    const dayTripMatch = dayTrip && placeLikeCity(dayTrip) && normalizeCityKey(dayTrip) === key;
    const skeletonMatch = cities.some((city) => normalizeCityKey(city) === key);
    const pinned = localityForSpan(list, day, plans);
    const broader =
      skeletonMatch &&
      pinned &&
      placeLikeCity(pinned) &&
      normalizeCityKey(pinned) !== key;
    const acceptable = dayTripMatch || (placeLikeCity(dest) && skeletonMatch && !fragment(dest) && !broader);
    if (acceptable) continue;
    let next = "";
    const legs = list.filter((other) => (other.dayIndex ?? 0) === day && isTravelItem(other));
    if (broader && pinned && placeLikeCity(pinned)) {
      next = pinned;
    } else if (legs[0] === item && dayTrip && placeLikeCity(dayTrip) && normalizeCityKey(dayTrip) !== normalizeCityKey(base)) {
      next = dayTrip;
    } else if (base && placeLikeCity(base) && !(pinned && normalizeCityKey(pinned) !== normalizeCityKey(base))) {
      next = base;
    } else if (pinned && placeLikeCity(pinned)) {
      next = pinned;
    }
    if (!next || normalizeCityKey(next) === key) continue;
    const modeMatch = String(item.title || "").match(/^(train|bus|drive|flight|ferry|travel|walk|transit)\b/i);
    const mode = (modeMatch ? modeMatch[1] : "travel").toLowerCase();
    item.title = `${MODE_WORD[mode] || "Travel"} to ${next}`;
    if (item.kind === "flight") item.flightToCode = next;
    else if (typeof item.location === "string" && /\sto\s/i.test(item.location)) {
      item.location = item.location.replace(/\sto\s[\s\S]*$/i, ` to ${next}`);
    }
  }
  return list;
}

/**
 * High-confidence holiday dates from the model, with the year.
 * A stated length still sets how many days; the holiday sets the start.
 * A low-confidence guess is ignored.
 */
export function applyTrustedHolidayDates(trip, intent, guess) {
  if (!trip || !intent?.holidayPhrase || intent.startDate) return false;
  if (!trustHolidayGuess(guess)) return false;
  const stated =
    intent.days >= 2 &&
    intent.daysSource &&
    intent.daysSource !== "holiday" &&
    intent.daysSource !== "holiday_default";
  let end = guess.end;
  if (stated) {
    const startMs = Date.parse(`${guess.start}T00:00:00.000Z`);
    if (!Number.isFinite(startMs)) return false;
    end = new Date(startMs + (intent.days - 1) * 86400000).toISOString().slice(0, 10);
  } else {
    const span =
      Math.round(
        (Date.parse(`${guess.end}T00:00:00.000Z`) - Date.parse(`${guess.start}T00:00:00.000Z`)) / 86400000
      ) + 1;
    if (span >= 2 && span <= 30) {
      intent.days = span;
      intent.daysSource = "holiday";
    }
  }
  trip.isDatesSet = true;
  trip.startDate = guess.start;
  trip.endDate = end;
  trip.unscheduledDaysCount = 0;
  intent.startDate = guess.start;
  intent.endDate = end;
  intent.datesSource = "holiday";
  intent.datesAssumed = true;
  if (!intent.holiday) intent.holiday = intent.holidayPhrase;
  return true;
}

/**
 * The hotel title and the address have to name the same base.
 * A title that names a different base city is stripped of that city when the
 * address already names this day's city.
 */
export function alignHotelTitles(items, dayPlans) {
  const plans = Array.isArray(dayPlans) ? dayPlans : [];
  const cities = [];
  for (const day of plans) {
    const city = String(day?.city || "").trim();
    if (city && !cities.some((name) => normalizeCityKey(name) === normalizeCityKey(city))) cities.push(city);
  }
  return (Array.isArray(items) ? items : []).map((item) => {
    if (!isHotelItem(item)) return item;
    const here = String(plans[item.dayIndex ?? 0]?.city || "").trim();
    if (!here) return item;
    const title = String(item.title || "");
    const location = String(item.location || "");
    if (!mentionsCity(location, here) || mentionsCity(title, here)) return item;
    const foreign = cities.find((city) => normalizeCityKey(city) !== normalizeCityKey(here) && mentionsCity(title, city));
    if (!foreign) return item;
    const stripped = title
      .replace(new RegExp(`\\b${foreign.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i"), " ")
      .replace(/\s{2,}/g, " ")
      .replace(/^[\s,.-]+|[\s,.-]+$/g, "")
      .trim();
    if (stripped.length < 3) return item;
    return { ...item, title: stripped };
  });
}

/**
 * A multi-day trip keeps a real hotel on day 1. Folding may move one forward.
 * It may not leave zero hotels.
 */
export function ensureHotelCoverage(items, dayCount) {
  const n = Math.max(0, Math.floor(Number(dayCount) || 0));
  let list = (Array.isArray(items) ? items : []).map((item) => ({ ...item }));
  if (n < 2) return list;
  const hotels = () => list.filter(isHotelItem);
  const named = () => hotels().filter((item) => !isPlaceholderStay(item.title));
  if (!hotels().length) return list;
  if (!named().some((item) => (item.dayIndex ?? 0) === 0)) {
    const pick = named().sort((a, b) => (a.dayIndex ?? 0) - (b.dayIndex ?? 0))[0];
    if (pick) {
      list = list.filter((item) => !(isHotelItem(item) && (item.dayIndex ?? 0) === 0 && isPlaceholderStay(item.title)));
      pick.dayIndex = 0;
    }
  }
  if (n > 1 && !hotels().some((item) => !isPlaceholderStay(item.title)) && named().length === 0) {
    return list;
  }
  return list;
}

async function callSkeleton(callGemini, userMessage, dayCount, skeletonSystem, thinkingLevel) {
  return callGemini(
    { ...userMessage, outputRequirements: `days must have exactly ${dayCount} entries. Each day is a city plus 1–2 anchor venue names. city is a locality with coordinates, never a country, a region, or a phrase copied from the user. arriveBy and dayTripBy are required: a mode when the base changes or the day is a day trip, otherwise null. null arriveBy on a city change is invalid. Set dayTrip only for a sight in another city under about 2 hours each way, and set dayTripBy to walk, transit, drive, bus, train, ferry, or flight. When the user named a holiday and no dates, set holidayStart and holidayEnd as YYYY-MM-DD with the year. Set holidayConfidence high when you know that next occurrence, including a school break or a lunar festival. Set holidayConfidence low and both dates null only when you would be guessing.` },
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
  modeHint = "",
  roadTrip = false,
  schedule = null,
  acceptHolidayDates = false,
  statedDuration = false,
  routePlaces = [],
  oneNightBases = false,
  cityStays = null,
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
  const holidayGuess = readHolidayGuess(s);
  // High-confidence model dates, with the year. A stated length still wins
  // on how many days; the holiday only anchors the start. Low confidence stays unset.
  if (acceptHolidayDates && trustHolidayGuess(holidayGuess) && !(trip.isDatesSet && trip.startDate && trip.endDate)) {
    trip.isDatesSet = true;
    trip.startDate = holidayGuess.start;
    if (statedDuration) {
      const startMs = Date.parse(`${holidayGuess.start}T00:00:00.000Z`);
      trip.endDate = new Date(startMs + (dayCount - 1) * 86400000).toISOString().slice(0, 10);
    } else {
      trip.endDate = holidayGuess.end;
    }
    trip.unscheduledDaysCount = 0;
  }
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
  const skeletonBody = s;
  const perDay = Boolean(cityStays?.perDay);
  const cap = perDay
    ? Math.max(cityStays.stays.length, maxBases(dayCount, pace || "balanced"))
    : maxBases(dayCount, pace || "balanced");
  let dayPlans = collapseToBaseLimit(
    normalizeDayPlans(s.days || s.trip?.days, dayCount, destination),
    cap,
    { keepOneNights: roadTrip || perDay }
  );
  // The user's own city list wins over folding. A route that only named places
  // still gets each one back, then the days/4 cap is applied again so that
  // pass cannot leave more bases than the trip can hold.
  if (cityStays?.stays?.length >= 2) {
    dayPlans = applyExplicitCityStays(dayPlans, cityStays);
  } else {
    dayPlans = ensureRequestedPlaces(dayPlans, routePlaces);
    dayPlans = collapseToBaseLimit(dayPlans, cap, { keepOneNights: roadTrip || perDay });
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
        schedule,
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
        schedule,
      });
    }
  }
  if (results.every((r) => !r.ok)) return { ok: false };
  log({ event: "chunked_create_trip", dayCount, chunks: chunks.map((c) => c.length), failedChunks: results.filter((r) => !r.ok).length });

  dayPlans = applyArrivalModes(dayPlans, results.flatMap((r) => r.arrivals || []));
  if (modeHint) {
    for (const plan of dayPlans) {
      if (plan?.dayTrip && !plan.dayTripBy) plan.dayTripBy = modeHint;
    }
  }
  const { items: stops } = dedupeStops(results.flatMap((r) => r.items || []));
  const chunkHotels = results.flatMap((r) => r.hotels || []);
  const { items: cityItems } = buildCityPlanItems({
    dayPlans,
    dayCount,
    hotel,
    namedStay,
    fallbackCity: destination,
    chunkHotels,
    modeHint,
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
    holidayGuess: acceptHolidayDates ? holidayGuess : null,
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
 * Repair every deficient day in one parallel batch (never one day after another).
 * Returns the new raw items (caller sanitizes + merges).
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
  schedule = null,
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
        repair: true,
        schedule,
      });
    })
  );
  return results.flatMap((r) => r.items || []);
}

export { titleSet };
