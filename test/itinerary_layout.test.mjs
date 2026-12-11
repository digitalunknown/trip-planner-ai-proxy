// Deterministic day layout + request time budget.
// Run: node --test test/*.mjs
import test from "node:test";
import assert from "node:assert/strict";

import {
  layoutItinerary,
  parseClockMinutes,
  formatClock,
  countUntimedStops,
} from "../lib/itineraryLayout.js";

process.env.GEMINI_API_KEY = "test-key";
const handler = (await import("../api/ai.js")).default;

function stop(title, dayIndex, startTime, endTime, category = "attraction", notes = "") {
  return {
    id: "",
    kind: "activity",
    include: true,
    dayID: null,
    dayIndex,
    dayLabel: dayIndex == null ? "" : `Day ${dayIndex + 1}`,
    title,
    subtitle: "",
    location: `${title}, Lisbon`,
    notes,
    startTime,
    endTime,
    checklistItemsText: "",
    flightFromCode: "",
    flightToCode: "",
    flightNumber: "",
    confidence: 0.8,
    sourceSnippet: "",
    category,
  };
}

function extra(kind, title) {
  return { ...stop(title, 0, null, null, ""), kind };
}

function makeRes() {
  return {
    statusCode: null,
    payload: null,
    headers: {},
    setHeader(k, v) {
      this.headers[k] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
  };
}

function stubGemini(results) {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push(JSON.parse(options.body));
    const next = results[Math.min(calls.length - 1, results.length - 1)];
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(next) }] } }],
        }),
    };
  };
  return calls;
}

const minutes = (hhmm) => parseClockMinutes(hhmm);

test("parses the time formats the model actually returns", () => {
  assert.equal(parseClockMinutes("08:45"), 8 * 60 + 45);
  assert.equal(parseClockMinutes("8:45"), 8 * 60 + 45);
  assert.equal(parseClockMinutes("8:45 PM"), 20 * 60 + 45);
  assert.equal(parseClockMinutes("12:15 am"), 15);
  assert.equal(parseClockMinutes("7pm"), 19 * 60);
  // ISO keeps the wall clock as written (destination local time).
  assert.equal(parseClockMinutes("2026-12-10T08:45:00Z"), 8 * 60 + 45);
  assert.equal(parseClockMinutes("2026-12-10T19:30:00+00:00"), 19 * 60 + 30);
  assert.equal(parseClockMinutes(""), null);
  assert.equal(parseClockMinutes("morning"), null);
  assert.equal(formatClock(545), "09:05");
});

test("an untimed first stop starts the day instead of landing after dinner", () => {
  // QA: "8:45 PM – 10:00 PM · Start your day with specialty coffee".
  const items = layoutItinerary([
    stop("Specialty coffee", 0, null, null, "cafe", "Start your day with specialty coffee"),
    stop("Senso-ji", 0, "10:30", "12:00"),
    stop("Lunch", 0, "12:30", "13:45", "restaurant"),
    stop("Dinner", 0, "19:00", "20:15", "restaurant"),
  ]);
  assert.deepEqual(
    items.map((i) => [i.title, i.startTime]),
    [
      ["Specialty coffee", "09:00"],
      ["Senso-ji", "10:30"],
      ["Lunch", "12:30"],
      ["Dinner", "19:00"],
    ]
  );
});

test("a morning stop timed at night is moved to the morning", () => {
  const items = layoutItinerary([
    stop("Museum", 0, "10:30", "12:30", "museum"),
    stop("Dinner", 0, "19:00", "20:15", "restaurant"),
    stop("Specialty coffee", 0, "20:45", "22:00", "cafe", "Start your day with specialty coffee"),
  ]);
  assert.equal(items[0].title, "Specialty coffee");
  assert.ok(minutes(items[0].startTime) < 10 * 60 + 30, items[0].startTime);
  assert.ok(minutes(items[0].endTime) <= 10 * 60 + 30, items[0].endTime);
});

test("a dinner written with a morning clock gets the AM/PM slip fixed", () => {
  const [dinner] = layoutItinerary([stop("Dinner at Cervejaria Ramiro", 0, "08:00", "09:30", "restaurant", "Seafood dinner")]);
  assert.equal(dinner.startTime, "20:00");
  assert.equal(dinner.endTime, "21:30");
  const [fado] = layoutItinerary([stop("Casa de Fado", 0, "08:00", "09:30", "restaurant", "Fado dinner")]);
  assert.equal(fado.startTime, "20:00");
  assert.equal(fado.endTime, "21:30");
});

test("morning museums and sunset viewpoints keep the clock they were given", () => {
  const items = layoutItinerary([
    stop("Museu do Fado", 0, "09:30", "11:00", "museum", "Fado history"),
    stop("Tile Museum", 0, "11:15", "12:30", "museum", "Book dinner nearby after"),
    stop("Miradouro da Graça", 0, "16:30", "17:15", "viewpoint", "First stop in Alfama for sunset"),
    stop("Dinner in Alfama", 0, "19:30", "21:00", "restaurant", "Fado dinner"),
  ]);
  assert.deepEqual(
    items.map((i) => [i.title, i.startTime, i.endTime]),
    [
      ["Museu do Fado", "09:30", "11:00"],
      ["Tile Museum", "11:15", "12:30"],
      ["Miradouro da Graça", "16:30", "17:15"],
      ["Dinner in Alfama", "19:30", "21:00"],
    ]
  );
});

test("an untimed start-your-day stop listed after dinner still opens the morning", () => {
  const items = layoutItinerary([
    stop("Dinner", 0, "19:00", "20:30", "restaurant"),
    stop("Specialty coffee", 0, null, null, "cafe", "Start your day with specialty coffee"),
    stop("Museum", 0, "10:30", "12:30", "museum"),
  ]);
  assert.deepEqual(
    items.map((i) => [i.title, i.startTime]),
    [
      ["Specialty coffee", "09:00"],
      ["Museum", "10:30"],
      ["Dinner", "19:00"],
    ]
  );
});

test("an untimed dinner is not parked at 09:00", () => {
  const [dinner] = layoutItinerary([
    stop("Dinner in Bairro Alto", 0, null, null, "restaurant", "Seafood dinner"),
  ]);
  assert.equal(dinner.startTime, "18:30");
});

test("a day pushed past midnight still has no overlapping clocks", () => {
  const items = layoutItinerary(
    Array.from({ length: 8 }, (_, i) => stop(`Stop ${i}`, 0, "09:00", "12:00", "museum"))
  );
  for (let i = 1; i < items.length; i++) {
    assert.ok(
      minutes(items[i].startTime) >= minutes(items[i - 1].endTime),
      `${items[i - 1].title} ${items[i - 1].endTime} overlaps ${items[i].title} ${items[i].startTime}`
    );
    assert.notEqual(
      `${items[i].startTime}-${items[i].endTime}`,
      `${items[i - 1].startTime}-${items[i - 1].endTime}`
    );
  }
  assert.equal(items[0].startTime, "09:00", "stops that already fit stay put");
  assert.ok(minutes(items[items.length - 1].endTime) <= 23 * 60 + 59);
});

test("overlapping stops are pushed later and every day is ordered", () => {
  const items = layoutItinerary([
    stop("Miradouro da Graça", 1, "17:30", "18:15", "viewpoint"),
    stop("Hotel", 0, null, null, "hotel"),
    stop("Miradouro de Santa Luzia", 1, "17:00", "17:45", "viewpoint"),
    stop("Lunch", 0, "12:30", "13:45", "restaurant"),
    extra("checklist", "Packing"),
    stop("Breakfast", 0, "08:30", "09:15", "cafe", "Breakfast pastries"),
  ]);
  assert.deepEqual(
    items.map((i) => `${i.dayIndex}:${i.title}`),
    ["0:Hotel", "0:Breakfast", "0:Lunch", "0:Packing", "1:Miradouro de Santa Luzia", "1:Miradouro da Graça"]
  );
  const day2 = items.filter((i) => i.dayIndex === 1);
  assert.ok(minutes(day2[1].startTime) >= minutes(day2[0].endTime), "no overlap on day 2");
  assert.equal(countUntimedStops(items), 0);
});

test("a morning flight is the first item of its day", () => {
  const items = layoutItinerary([
    stop("Hotel Alfonso", 0, null, null, "hotel"),
    stop("Alcazar", 0, "15:00", "17:00"),
    {
      kind: "flight",
      dayIndex: 0,
      title: "Flight to Barcelona",
      startTime: "08:00",
      endTime: "11:09",
      flightFromCode: "Seville",
      flightToCode: "Barcelona",
      location: "",
      category: "",
    },
  ]);
  assert.equal(items[0].kind, "flight");
  assert.equal(items[0].title, "Flight to Barcelona");
  assert.equal(items[0].flightFromCode, "Seville");
  assert.equal(items[0].flightToCode, "Barcelona");
  assert.equal(items[0].location, "");
  assert.equal(items[1].title, "Hotel Alfonso");
  assert.ok(items.findIndex((i) => i.title === "Alcazar") > 0);
});

test("create_trip responses come back laid out day by day", async () => {
  stubGemini([
    {
      intent: "full_itinerary",
      clarificationNeeded: false,
      clarificationPrompt: "",
      alternatives: [],
      trip: {
        name: "3 Days of Scenic Lisbon",
        destination: "Lisbon, Portugal",
        isDatesSet: false,
        startDate: null,
        endDate: null,
        unscheduledDaysCount: 3,
        summary: "Viewpoints and food.",
        confidence: 0.9,
      },
      items: [
        stop("Hotel Avenida Palace", 0, null, null, "hotel"),
        stop("Dinner in Alfama", 0, "19:30", "21:00", "restaurant", "Fado dinner"),
        stop("Miradouro de Santa Luzia", 0, "10:00", "10:45", "viewpoint"),
        stop("Time Out Market", 0, "12:30", "13:45", "restaurant"),
        stop("Pastéis de Belém", 1, null, null, "cafe", "Start your day with pastries"),
        stop("Jerónimos Monastery", 1, "10:30", "12:30", "museum"),
        stop("LX Factory", 1, "14:30", "16:00", "shopping"),
        stop("Dinner in Bairro Alto", 1, "20:00", "21:30", "restaurant"),
        stop("Castelo de São Jorge", 2, "10:00", "11:30", "attraction"),
        stop("Lunch at A Cevicheria", 2, "13:00", "14:15", "restaurant"),
        stop("Miradouro da Senhora do Monte", 2, "17:00", "17:45", "viewpoint"),
        extra("checklist", "Lisbon packing"),
        extra("reminder", "Buy a Lisboa Card"),
      ],
    },
  ]);
  const res = makeRes();
  await handler(
    {
      method: "POST",
      body: { mode: "create_trip", text: "3 days in Lisbon, we love viewpoints", rawText: "3 days in Lisbon, we love viewpoints" },
    },
    res
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.routing.resolvedMode, "create_trip");
  const items = res.payload.items;
  const days = items.map((i) => i.dayIndex);
  assert.deepEqual([...days].sort((a, b) => a - b), days, "items are grouped by day");
  const day1 = items.filter((i) => i.dayIndex === 0 && i.kind === "activity" && i.category !== "hotel");
  assert.deepEqual(
    day1.map((i) => i.title),
    ["Miradouro de Santa Luzia", "Time Out Market", "Dinner in Alfama"]
  );
  const pasteis = items.find((i) => i.title === "Pastéis de Belém");
  assert.ok(minutes(pasteis.startTime) < 10 * 60 + 30, pasteis.startTime);
});

test("create_trip prompt asks for full days on a short trip", async () => {
  const calls = stubGemini([{ intent: "full_itinerary", clarificationNeeded: false, clarificationPrompt: "", alternatives: [], trip: { name: "Lisbon", destination: "Lisbon", isDatesSet: false, startDate: null, endDate: null, unscheduledDaysCount: 3, summary: "", confidence: 0.9 }, items: Array.from({ length: 12 }, (_, k) => stop(`Stop ${k}`, k % 3, null, null)) }]);
  await handler({ method: "POST", body: { mode: "create_trip", text: "3 days in Lisbon, we love viewpoints" } }, makeRes());
  const user = JSON.parse(calls[0].contents[0].parts[0].text);
  assert.match(user.text, /4–6 timed stops per day/);
  assert.match(user.outputRequirements, /4–6 timed stops per day/);
  assert.doesNotMatch(user.text, /not 4 meals per day/);
  assert.match(calls[0].systemInstruction.parts[0].text, /How a real travel day works/);
});

test("plan_day options lists keep the model's order and null times", async () => {
  stubGemini([
    {
      intent: "options_list",
      clarificationNeeded: false,
      clarificationPrompt: "",
      items: ["A", "B", "C", "D", "E", "F", "G", "H"].map((t) => stop(`Hotel ${t}`, null, null, null, "hotel")),
    },
  ]);
  const res = makeRes();
  await handler({ method: "POST", body: { mode: "plan_day", text: "find me 8 hotels in Lisbon" } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(
    res.payload.items.map((i) => i.title),
    ["Hotel A", "Hotel B", "Hotel C", "Hotel D", "Hotel E", "Hotel F", "Hotel G", "Hotel H"]
  );
  assert.ok(res.payload.items.every((i) => i.startTime == null));
});

test("a short-trip refill asks for a full day, not one highlight", async () => {
  const calls = stubGemini([
    {
      intent: "full_itinerary",
      clarificationNeeded: false,
      clarificationPrompt: "",
      alternatives: [],
      trip: {
        name: "Lisbon",
        destination: "Lisbon, Portugal",
        isDatesSet: false,
        startDate: null,
        endDate: null,
        unscheduledDaysCount: 3,
        summary: "",
        confidence: 0.9,
      },
      // QA shape: enough items to clear the schema floor, but no hotel.
      items: Array.from({ length: 8 }, (_, i) =>
        stop(`Viewpoint ${i + 1}`, i % 3, "17:00", "19:30", "viewpoint")
      ),
    },
  ]);
  await handler(
    { method: "POST", body: { mode: "create_trip", text: "3 days in Lisbon, we love viewpoints" } },
    makeRes()
  );
  assert.ok(calls.length >= 2, "a hotel-only draft is refilled");
  const retry = JSON.parse(calls[1].contents[0].parts[0].text);
  assert.match(retry.text, /real hotel/);
  assert.match(retry.text, /morning stop/);
  assert.match(retry.text, /— lunch/);
  assert.match(retry.text, /— dinner/);
  assert.doesNotMatch(retry.text, /one real cafe/);
});

test("a Gemini call that hangs returns 504 instead of holding the app's loader", async (t) => {
  const realTimeout = AbortSignal.timeout;
  // Make the per-call timeout fire immediately.
  AbortSignal.timeout = () => AbortSignal.abort(new DOMException("timed out", "TimeoutError"));
  t.after(() => {
    AbortSignal.timeout = realTimeout;
  });
  let calls = 0;
  globalThis.fetch = async (url, options) => {
    calls += 1;
    if (options.signal?.aborted) throw options.signal.reason;
    throw new Error("should have been aborted");
  };
  const res = makeRes();
  await handler({ method: "POST", body: { mode: "create_trip", text: "3 days in Lisbon" } }, res);
  assert.equal(res.statusCode, 504);
  assert.equal(res.payload.error, "AI request timed out");
  assert.equal(calls, 1, "a timed-out call is not retried");
});
