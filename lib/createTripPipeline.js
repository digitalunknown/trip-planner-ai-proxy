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
 * 2. For trips of CHUNK_MIN_DAYS+ days: a small SKELETON call (trip shell,
 *    hotel, packing list, reminders, one area+theme per day) followed by
 *    day CHUNKS (<= CHUNK_DAYS days each) generated in PARALLEL. Wall time
 *    is skeleton + the slowest chunk instead of growing with trip length, and
 *    every day gets a real plan instead of the "1–2 stops a day" a single
 *    response had to settle for to fit.
 * 3. fillDays(): a targeted repair that generates only the days a finished
 *    plan left empty.
 *
 * Everything takes `callGemini(message, options)` so it is testable offline.
 */

export const CHUNK_MIN_DAYS = 6;
export const CHUNK_DAYS = 5;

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

export function buildSkeletonSchema(intents) {
  return {
    type: "object",
    properties: {
      intent: { type: "string", enum: intents },
      clarificationNeeded: { type: "boolean" },
      clarificationPrompt: { type: "string" },
      trip: { type: "object", properties: COMPACT_TRIP_PROPERTIES, required: COMPACT_TRIP_REQUIRED },
      hotel: {
        type: "object",
        properties: {
          title: { type: "string" },
          location: { type: "string" },
          latitude: { type: "number", nullable: true },
          longitude: { type: "number", nullable: true },
        },
        required: ["title", "location"],
      },
      packingList: { type: "string" },
      reminders: { type: "array", items: { type: "string" } },
      days: {
        type: "array",
        items: {
          type: "object",
          properties: { area: { type: "string" }, theme: { type: "string" } },
          required: ["area", "theme"],
        },
      },
    },
    required: ["intent", "clarificationNeeded", "clarificationPrompt", "trip", "hotel", "packingList", "reminders", "days"],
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
  return `You are TripStacks AI. You frame a NEW trip for an iOS trip planner. Another step writes each day's stops from your frame, so be decisive and consistent.

Return ONLY JSON for the schema.
- intent: full_itinerary when the user stated a length or dates; get_started only for a vague ask; clarification_needed only when no destination can be inferred at all.
- ALWAYS draft ONE concrete trip. If the user gave no destination ("somewhere warm", "for the holidays"), choose the single best destination for their dates, season, party and interests. Never offer choices.
- trip.name: short title. trip.destination: a geocodeable city or region. trip.summary: one or two sentences.
- Dates: follow the dates and length in the request exactly. isDatesSet=true with YYYY-MM-DD when dates are given, unscheduledDaysCount 0. Otherwise isDatesSet=false, dates null, unscheduledDaysCount=${dayCount}.
- hotel: one real hotel (or the stay the user named) well placed for the trip.
- packingList: 8–10 short lines separated by newlines, tuned to the destination and season.
- reminders: 2–3 short practical reminders (documents, reservations, transit).
- days: EXACTLY ${dayCount} entries in order, one per day. area = the neighborhood or district that day centers on; theme = a few words. Vary areas, keep each day geographically tight, make the last day lighter if it is a departure day.`;
}

export function buildDayChunkSystemPrompt({ humanDayRules, categories }) {
  return `You are TripStacks AI. Write the day-by-day stops for specific days of an existing trip. The trip, hotel and per-day areas are given. Return ONLY JSON for the schema.

Each item:
- kind "activity" for every stop (meals included). category is one of: ${categories.join(", ")}.
- dayIndex: the 0-based day it belongs to. Only the days you were asked for.
- title: the real venue name. location: street address or "venue, city" that a maps search finds. notes: one short sentence (max 12 words).
- startTime and endTime: local "HH:mm" 24-hour. Stops in a day are in time order, morning to night, no overlaps.
- latitude/longitude: approximate, when you are confident.
- Do NOT add hotel, checklist or reminder items. Real, specific venues only; never repeat a venue across days.

${humanDayRules}`;
}

function isStop(item) {
  return item && item.kind === "activity" && String(item.category || "").toLowerCase() !== "hotel";
}

/** Titles used by a list of items, lower-cased. */
function titleSet(items) {
  return new Set(items.map((i) => String(i?.title || "").trim().toLowerCase()).filter(Boolean));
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
}) {
  const first = dayIndexes[0];
  const last = dayIndexes[dayIndexes.length - 1];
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
    days: dayIndexes.map((d) => ({ dayIndex: d, area: dayPlans?.[d]?.area || "", theme: dayPlans?.[d]?.theme || "" })),
    pace: pace || "balanced",
    ...(travelers ? { travelers } : {}),
    ...(userMessage.preferences ? { preferences: userMessage.preferences } : {}),
    ...(avoidTitles.length ? { alreadyPlanned: avoidTitles.slice(0, 40) } : {}),
    outputRequirements:
      `Return items for dayIndex ${dayIndexes.join(", ")} ONLY. Every one of those days needs ${stopsGuide}. ` +
      `Notes under 12 words. Valid complete JSON only.`,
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
    (i) => isStop(i) && Number.isInteger(i.dayIndex) && allowed.has(i.dayIndex)
  );
  return { ok: true, items };
}

/**
 * Skeleton + parallel day chunks. Resolves to a firstCall-shaped result
 * ({ ok, result, finishReason, usage }) or { ok:false } so the caller can fall
 * back to the single-call path.
 */
export async function runChunkedCreateTrip({
  callGemini,
  userMessage,
  intents,
  dayCount,
  pace,
  travelers,
  stopsGuide,
  skeletonSystem,
  chunkSystem,
  ask,
  hasBudget,
  log = () => {},
}) {
  const sk = await callGemini(
    { ...userMessage, outputRequirements: `Frame this ${dayCount}-day trip. days must have exactly ${dayCount} entries.` },
    {
      responseSchema: buildSkeletonSchema(intents),
      systemInstruction: skeletonSystem,
      // Pinned to low; see the day-chunk call. GEMINI_THINKING_LEVELS_JSON flips
      // only the single-call path (trips under CHUNK_MIN_DAYS).
      thinkingLevel: "low",
      maxOutputTokens: 4096,
      temperature: 0.5,
      label: "skeleton",
    }
  );
  if (!sk.ok || !sk.result?.trip) return { ok: false };
  const s = sk.result;
  if (s.clarificationNeeded) {
    return {
      ok: true,
      finishReason: "STOP",
      result: {
        intent: s.intent,
        clarificationNeeded: true,
        clarificationPrompt: s.clarificationPrompt || "",
        trip: s.trip,
        items: [],
        alternatives: [],
      },
    };
  }

  const chunks = chunkDays(dayCount);
  const results = await Promise.all(
    chunks.map((dayIndexes) =>
      generateDayChunk({
        callGemini,
        userMessage,
        trip: s.trip,
        hotel: s.hotel,
        dayPlans: s.days,
        dayIndexes,
        dayCount,
        stopsGuide,
        pace,
        travelers,
        systemInstruction: chunkSystem,
        ask,
      })
    )
  );
  // One retry for a chunk that failed outright, while there is time.
  for (let c = 0; c < chunks.length; c++) {
    if (!results[c].ok && hasBudget()) {
      results[c] = await generateDayChunk({
        callGemini, userMessage, trip: s.trip, hotel: s.hotel, dayPlans: s.days,
        dayIndexes: chunks[c], dayCount, stopsGuide, pace, travelers, systemInstruction: chunkSystem, ask,
      });
    }
  }
  if (results.every((r) => !r.ok)) return { ok: false };
  log({ event: "chunked_create_trip", dayCount, chunks: chunks.map((c) => c.length), failedChunks: results.filter((r) => !r.ok).length });

  const seen = new Set();
  const stops = [];
  for (const r of results) {
    for (const item of r.items) {
      const key = String(item.title || "").trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      stops.push(item);
    }
  }
  const items = [
    {
      kind: "activity",
      category: "hotel",
      dayIndex: 0,
      title: s.hotel?.title || "",
      location: s.hotel?.location || "",
      notes: "",
      startTime: null,
      endTime: null,
      latitude: s.hotel?.latitude ?? null,
      longitude: s.hotel?.longitude ?? null,
    },
    {
      kind: "checklist",
      category: "",
      dayIndex: 0,
      title: "Packing list",
      location: "",
      notes: "",
      startTime: null,
      endTime: null,
      checklistItemsText: s.packingList || "",
    },
    ...(Array.isArray(s.reminders) ? s.reminders : []).slice(0, 3).map((text) => ({
      kind: "reminder",
      category: "",
      dayIndex: 0,
      title: String(text || ""),
      location: "",
      notes: "",
      startTime: null,
      endTime: null,
    })),
    ...stops,
  ].filter((i) => i.title);
  return {
    ok: true,
    finishReason: "STOP",
    result: {
      intent: s.intent === "clarification_needed" ? "full_itinerary" : s.intent,
      clarificationNeeded: false,
      clarificationPrompt: "",
      trip: s.trip,
      items,
      alternatives: [],
    },
  };
}

/**
 * Generate only the days a finished plan left empty (parallel chunks).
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
}) {
  const groups = [];
  for (let i = 0; i < emptyDays.length; i += CHUNK_DAYS) groups.push(emptyDays.slice(i, i + CHUNK_DAYS));
  const results = await Promise.all(
    groups.map((dayIndexes) =>
      generateDayChunk({
        callGemini,
        userMessage,
        trip,
        hotel: hotelTitle ? { title: hotelTitle, location: "" } : null,
        dayPlans: null,
        dayIndexes,
        dayCount,
        stopsGuide,
        pace,
        travelers,
        systemInstruction: chunkSystem,
        ask,
        avoidTitles,
      })
    )
  );
  return results.flatMap((r) => r.items);
}

export { titleSet };
