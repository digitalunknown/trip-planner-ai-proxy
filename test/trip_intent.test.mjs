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

test("handler: model's N+1-day dates are trimmed to the asked 10 days and flagged assumed", async () => {
  const items = [stop(0, "hotel", "Hotel A", null, null)];
  for (let d = 0; d < 10; d++) {
    items.push(stop(d, "cafe", `Cafe ${d}`, "09:00", "10:00"), stop(d, "restaurant", `Lunch ${d}`, "12:30", "13:30"), stop(d, "restaurant", `Dinner ${d}`, "19:30", "21:00"));
  }
  stubGemini({
    intent: "full_itinerary", clarificationNeeded: false, clarificationPrompt: "",
    trip: { name: "Holidays", destination: "Lisbon, Portugal", isDatesSet: true, startDate: "2026-12-20", endDate: "2026-12-30", unscheduledDaysCount: 0, summary: "x", confidence: 0.9 },
    items, alternatives: [],
  });
  const res = makeRes();
  await handler({ method: "POST", headers: {}, body: { mode: "create_trip", text: "I want a 10 day trip for the holidays" } }, res);
  assert.equal(res.statusCode, 200);
  const { trip, tripIntent } = res.payload;
  assert.equal(trip.isDatesSet, true);
  assert.match(trip.startDate, /-12-22$/);
  const span = (Date.parse(trip.endDate) - Date.parse(trip.startDate)) / 86400000 + 1;
  assert.equal(span, 10);
  assert.equal(tripIntent.days, 10);
  assert.equal(tripIntent.datesAssumed, true);
  assert.equal(tripIntent.satisfied, true);
});

test("handler: requireItinerary turns a 'where should we go' ask into an itinerary", async () => {
  const items = [stop(0, "hotel", "Hotel A", null, null)];
  for (let d = 0; d < 10; d++) items.push(stop(d, "restaurant", `Lunch ${d}`, "12:30", "13:30"));
  const calls = stubGemini({
    intent: "full_itinerary", clarificationNeeded: false, clarificationPrompt: "",
    trip: { name: "T", destination: "Lisbon", isDatesSet: false, startDate: null, endDate: null, unscheduledDaysCount: 10, summary: "x", confidence: 0.9 },
    items, alternatives: [],
  });
  const res = makeRes();
  await handler(
    { method: "POST", headers: {}, body: { mode: "create_trip", requireItinerary: true, text: "where should we go for the holidays, 10 days" } },
    res
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.routing.isRecommendation, false);
  assert.equal(res.payload.routing.deliverable, "full_itinerary");
  assert.ok(calls.length >= 1);
});
