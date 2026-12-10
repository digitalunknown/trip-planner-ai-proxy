// Trip intent: duration / date / holiday / pace extraction and enforcement.
// Run: node --test test/trip_intent.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

process.env.GEMINI_API_KEY = "test-key";

import {
  extractTripIntent,
  inferDays,
  validateAgainstIntent,
  repairTripDates,
} from "../lib/tripIntent.js";

const handler = (await import("../api/ai.js")).default;
const TODAY = new Date("2026-12-10T18:00:00Z");

test("duration phrases", () => {
  const cases = [
    ["I want a 10 day trip for the holidays", 10],
    ["ten days in Thailand", 10],
    ["10 nights in Rome", 11],
    ["5 nights in Paris", 6],
    ["2 weeks in Japan", 14],
    ["two weeks in Italy", 14],
    ["a fortnight in Greece", 14],
    ["a week and a half in Spain", 10],
    ["a week in Vienna", 7],
    ["3-4 days in Rome", 4],
    ["long weekend in Lisbon", 3],
    ["a holiday in Rome", null],
  ];
  for (const [text, days] of cases) assert.equal(inferDays(text).days, days, text);
});

test("the holidays resolve to a late-December window and are flagged assumed", () => {
  const i = extractTripIntent("I want a 10 day trip for the holidays", TODAY);
  assert.equal(i.days, 10);
  assert.equal(i.startDate, "2026-12-22");
  assert.equal(i.endDate, "2026-12-31");
  assert.equal(i.datesAssumed, true);
  assert.equal(i.holiday, "the holidays");
});

test("explicit dates are never marked assumed; short ranges parse", () => {
  const i = extractTripIntent("Dec 23-30 in Vienna", TODAY);
  assert.deepEqual([i.startDate, i.endDate, i.days, i.datesAssumed], ["2026-12-23", "2026-12-30", 8, false]);
  const r = extractTripIntent("x", TODAY, { startDate: "2026-12-26", endDate: "2027-01-04" });
  assert.equal(r.days, 10);
  assert.equal(r.datesAssumed, false);
});

test("holiday windows roll forward when this year's has passed", () => {
  const i = extractTripIntent("Thanksgiving week in San Diego", TODAY);
  assert.equal(i.days, 7);
  assert.ok(i.startDate.startsWith("2027-11"));
});

test("pace and travelers", () => {
  const i = extractTripIntent("7 days in Mexico City, slow pace, with a toddler", TODAY);
  assert.equal(i.pace, "relaxed");
  assert.equal(i.travelers, "family with children");
});

test("validation flags empty days; date repair trims N+1 to N", () => {
  const stop = (d) => ({ kind: "activity", category: "restaurant", dayIndex: d });
  const items = [{ kind: "activity", category: "hotel", dayIndex: 0 }, stop(0), stop(0), stop(0), stop(2), stop(2), stop(2)];
  const v = validateAgainstIntent(items, { days: 3, pace: "balanced" });
  assert.deepEqual(v.emptyDays, [1]);
  assert.equal(v.ok, false);
  const trip = { isDatesSet: true, startDate: "2026-12-20", endDate: "2026-12-30" };
  repairTripDates(trip, { days: 10, datesSource: null });
  assert.equal(trip.endDate, "2026-12-29");
  const kept = { isDatesSet: true, startDate: "2026-12-26", endDate: "2027-01-04" };
  repairTripDates(kept, { days: 10, datesSource: "month_day" });
  assert.equal(kept.endDate, "2027-01-04");
});

function makeRes() {
  return {
    statusCode: null,
    payload: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(p) { this.payload = p; return this; },
  };
}
function stubGemini(result) {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push(JSON.parse(options.body));
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(result) }] } }] }),
    };
  };
  return calls;
}
function stop(day, category, title, start, end) {
  return {
    id: "", kind: "activity", include: true, dayID: null, dayIndex: day, dayLabel: `Day ${day + 1}`,
    title, subtitle: "", location: `${title}, Lisbon`, notes: "Good.", startTime: start, endTime: end,
    checklistItemsText: "", flightFromCode: "", flightToCode: "", flightNumber: "", confidence: 0.9,
    sourceSnippet: "", category,
  };
}

/** Routes a stubbed Gemini by the schema it is asked for: skeleton, day chunk or single call. */
function stubPipeline({ skeleton, single, failChunkOnce = false, dropDays = [] }) {
  const calls = [];
  let failed = false;
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    const props = body.generationConfig.responseSchema.properties;
    let out;
    if (props.hotel) {
      calls.push({ kind: "skeleton", body });
      out = skeleton;
    } else if (!props.intent) {
      const msg = JSON.parse(body.contents[0].parts[0].text);
      const days = msg.days.map((d) => d.dayIndex);
      calls.push({ kind: "chunk", days, body });
      if (failChunkOnce && !failed) {
        failed = true;
        return { ok: false, status: 500, text: async () => "boom" };
      }
      const items = [];
      for (const d of days) {
        if (days.length > 1 && dropDays.includes(d)) continue;
        items.push(
          stop(d, "cafe", `Cafe ${d}`, "09:00", "10:00"),
          stop(d, "restaurant", `Lunch ${d}`, "12:30", "13:30"),
          stop(d, "restaurant", `Dinner ${d}`, "19:30", "21:00")
        );
      }
      out = { items };
    } else {
      calls.push({ kind: "single", body });
      out = single;
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(out) }] } }] }),
    };
  };
  return calls;
}

const SKELETON = (days, extra = {}) => ({
  intent: "full_itinerary",
  clarificationNeeded: false,
  clarificationPrompt: "",
  trip: { name: "Holidays in Lisbon", destination: "Lisbon, Portugal", isDatesSet: true, startDate: "2026-12-20", endDate: "2026-12-30", unscheduledDaysCount: 0, summary: "x" },
  hotel: { title: "Hotel A", location: "Rua A 1, Lisbon" },
  packingList: "Jacket\nAdapter",
  reminders: ["Book Belcanto", "Navegante card"],
  days: Array.from({ length: days }, (_, i) => ({ area: `Area ${i}`, theme: `Theme ${i}` })),
  ...extra,
});

test("handler: 10 days = skeleton + 2 parallel chunks; dates trimmed to 10; flagged assumed; compact items", async () => {
  const calls = stubPipeline({ skeleton: SKELETON(10) });
  const res = makeRes();
  await handler({ method: "POST", headers: {}, body: { mode: "create_trip", text: "I want a 10 day trip for the holidays" } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(calls.map((c) => c.kind), ["skeleton", "chunk", "chunk"]);
  assert.deepEqual(calls[1].days, [0, 1, 2, 3, 4]);
  assert.deepEqual(calls[2].days, [5, 6, 7, 8, 9]);
  for (const c of calls) assert.equal(c.body.generationConfig.thinkingConfig.thinkingLevel, "low");
  const { trip, tripIntent, items } = res.payload;
  assert.match(trip.startDate, /-12-22$/);
  assert.equal((Date.parse(trip.endDate) - Date.parse(trip.startDate)) / 86400000 + 1, 10);
  assert.equal(tripIntent.days, 10);
  assert.equal(tripIntent.datesAssumed, true);
  assert.equal(tripIntent.satisfied, true);
  // every day 0..9 has 3 stops, hotel on day 0, wire format keeps the old fields
  for (let d = 0; d < 10; d++) {
    assert.equal(items.filter((i) => i.kind === "activity" && i.category !== "hotel" && i.dayIndex === d).length, 3);
  }
  assert.ok(items.some((i) => i.category === "hotel" && i.title === "Hotel A"));
  assert.ok(items.some((i) => i.kind === "checklist" && /Jacket/.test(i.checklistItemsText)));
  assert.equal(items.filter((i) => i.kind === "reminder").length, 2);
  const sample = items.find((i) => i.title === "Lunch 7");
  assert.equal(sample.dayLabel, "Day 8");
  assert.equal(sample.include, true);
  assert.equal(sample.dayID, null);
  assert.ok(sample.id.length > 10);
  assert.equal(typeof sample.confidence, "number");
});

test("handler: a failed chunk is retried; days left empty are filled without re-running the trip", async () => {
  const calls = stubPipeline({ skeleton: SKELETON(12), failChunkOnce: true, dropDays: [7] });
  const res = makeRes();
  await handler({ method: "POST", headers: {}, body: { mode: "create_trip", text: "Plan a 12 day trip to Lisbon" } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.tripIntent.days, 12);
  const kinds = calls.map((c) => c.kind);
  assert.equal(kinds[0], "skeleton");
  assert.ok(kinds.filter((k) => k === "chunk").length >= 4); // 3 chunks + retry (+ fill for day 7)
  assert.ok(calls.some((c) => c.kind === "chunk" && c.days.length === 1 && c.days[0] === 7));
  assert.equal(res.payload.tripIntent.satisfied, true);
  assert.ok(!kinds.includes("single"));
});

test("handler: short trips stay one compact call (no skeleton)", async () => {
  const items = [stop(0, "hotel", "Hotel A", null, null)];
  for (let d = 0; d < 3; d++) items.push(stop(d, "cafe", `Cafe ${d}`, "09:00", "10:00"), stop(d, "restaurant", `Lunch ${d}`, "12:30", "13:30"), stop(d, "restaurant", `Dinner ${d}`, "19:30", "21:00"), stop(d, "attraction", `Sight ${d}`, "15:00", "16:30"));
  const calls = stubPipeline({
    single: { intent: "full_itinerary", clarificationNeeded: false, clarificationPrompt: "", trip: { name: "T", destination: "Lisbon", isDatesSet: false, startDate: null, endDate: null, unscheduledDaysCount: 3, summary: "x" }, items },
  });
  const res = makeRes();
  await handler({ method: "POST", headers: {}, body: { mode: "create_trip", text: "Long weekend in Lisbon" } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(calls.map((c) => c.kind), ["single"]);
  const schema = calls[0].body.generationConfig.responseSchema;
  const itemProps = Object.keys(schema.properties.items.items.properties);
  for (const dropped of ["id", "include", "dayID", "dayLabel", "subtitle", "flightNumber", "confidence", "sourceSnippet"]) {
    assert.ok(!itemProps.includes(dropped), `compact schema should not ask for ${dropped}`);
  }
  assert.equal(calls[0].body.generationConfig.thinkingConfig.thinkingLevel, "low");
  assert.equal(res.payload.trip.unscheduledDaysCount, 3);
});

test("handler: requireItinerary turns a 'where should we go' ask into an itinerary", async () => {
  const calls = stubPipeline({ skeleton: SKELETON(10) });
  const res = makeRes();
  await handler(
    { method: "POST", headers: {}, body: { mode: "create_trip", requireItinerary: true, text: "where should we go for the holidays, 10 days" } },
    res
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.routing.isRecommendation, false);
  assert.equal(res.payload.routing.deliverable, "full_itinerary");
  assert.ok(res.payload.items.length > 20);
  assert.ok(calls.length >= 3);
});

test("without requireItinerary the discovery ask keeps its old behavior (picks list)", async () => {
  const calls = stubPipeline({ single: { intent: "destination_discovery", clarificationNeeded: false, clarificationPrompt: "", trip: { name: "", destination: "", isDatesSet: false, startDate: null, endDate: null, unscheduledDaysCount: 1, summary: "", confidence: 0.5 }, items: [stop(0, "other", "Lisbon", null, null)] } });
  const res = makeRes();
  await handler({ method: "POST", headers: {}, body: { mode: "create_trip", text: "where should we go for the holidays, 10 days" } }, res);
  assert.equal(res.payload.routing.isRecommendation, true);
  assert.ok(calls.length >= 1);
});
