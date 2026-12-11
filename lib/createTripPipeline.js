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
 * Travel items use kind "activity" + category "transport". The iOS decoder
 * (PlanDayItemKind) only knows activity | reminder | checklist | flight | place,
 * and applySeedItems always commits kind "flight" as TravelMode.flight. A train
 * or drive sent as a flight would render as a plane. An activity is the item
 * the day board already shows for ground travel ("Train to Kyoto").
 */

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

export function buildSkeletonSystemPrompt({ dayCount }) {
  return `You frame a trip in one small JSON object. Another step writes each day's stops from your frame.

- tripName: a short title. destination: the trip's main place (city, region, or country).
- days: EXACTLY ${dayCount} objects, in order, one per day.
- city: the base city slept in that night. Repeat the same city on consecutive days. Change city only when the trip actually moves. A one-city trip uses that city every day.
- anchors: 1 or 2 real venue names that day must include (a museum, a neighborhood market). No descriptions, no hotels, no meals.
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
- Do NOT add hotel, checklist, reminder, or travel items. Real, specific venues only.

${humanDayRules}`;
}

function isStop(item) {
  return item && item.kind === "activity" && String(item.category || "").toLowerCase() !== "hotel";
}

function isVenueStop(item) {
  if (!isStop(item)) return false;
  const cat = String(item.category || "").toLowerCase();
  if (cat === "transport") return false;
  if (/^travel\s+to\b/i.test(String(item.title || ""))) return false;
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
      if (sameVenueName(v.name, name)) return true;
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

/**
 * One hotel per base-city span, and a travel activity on the morning the
 * base city changes. The app renders that activity on the day; it does not
 * have a ground-transport kind separate from activity.
 */
export function buildCityPlanItems({ dayPlans, dayCount, hotel, namedStay, fallbackCity }) {
  const spans = citySpans(dayPlans, dayCount, fallbackCity);
  const items = [];
  spans.forEach((span, i) => {
    const modelHotel = hotel?.title ? hotel : null;
    const hotelMatches =
      modelHotel &&
      (spans.length === 1 ||
        normalizeCityKey(modelHotel.location).includes(span.key) ||
        normalizeCityKey(modelHotel.title).includes(span.key));
    const useNamed = spans.length === 1 && namedStay && !hotelMatches;
    items.push(
      blankItem({
        category: "hotel",
        dayIndex: span.days[0],
        title: hotelMatches ? modelHotel.title : useNamed ? namedStay : `Stay in ${span.city}`,
        location: hotelMatches ? modelHotel.location || span.city : span.city,
        notes: spans.length > 1 ? `Base for days ${span.days[0] + 1}–${span.days[span.days.length - 1] + 1}.` : "",
        latitude: hotelMatches ? modelHotel.latitude ?? null : null,
        longitude: hotelMatches ? modelHotel.longitude ?? null : null,
      })
    );
    if (i > 0) {
      const prev = spans[i - 1];
      items.push(
        blankItem({
          category: "transport",
          dayIndex: span.days[0],
          title: `Travel to ${span.city}`,
          location: `${prev.city} to ${span.city}`,
          notes: `From ${prev.city} to ${span.city}.`,
          startTime: "08:00",
          endTime: "11:00",
        })
      );
    }
  });
  return { spans, items };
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
    outputRequirements:
      `Return items for dayIndex ${dayIndexes.join(", ")} ONLY. Every one of those days needs ${stopsGuide}. ` +
      `Use that day's anchors. Do not use anything in doNotUse. Notes under 12 words. Valid complete JSON only.`,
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
  if (!call.ok || !Array.isArray(call.result?.items)) return { ok: false, items: [] };
  const allowed = new Set(dayIndexes);
  const items = call.result.items.filter(
    (i) => isVenueStop(i) && Number.isInteger(i.dayIndex) && allowed.has(i.dayIndex)
  );
  return { ok: true, items };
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
  const dayPlans = normalizeDayPlans(s.days || s.trip?.days, dayCount, destination);
  const hotel = s.hotel && typeof s.hotel === "object" ? s.hotel : null;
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

  const { items: stops } = dedupeStops(results.flatMap((r) => r.items));
  const { items: cityItems } = buildCityPlanItems({
    dayPlans,
    dayCount,
    hotel,
    namedStay,
    fallbackCity: destination,
  });
  const packing = String(s.packingList || "").trim() || DEFAULT_PACKING;
  const reminders = Array.isArray(s.reminders) && s.reminders.length
    ? s.reminders.slice(0, 3)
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
      intent: s.intent === "clarification_needed" ? "full_itinerary" : s.intent || "full_itinerary",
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
      });
    })
  );
  return results.flatMap((r) => r.items);
}

export { titleSet };
