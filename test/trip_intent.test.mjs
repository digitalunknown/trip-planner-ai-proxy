// Trip intent: duration / date / holiday / pace extraction and enforcement.
// Run: node --test test/trip_intent.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

process.env.GEMINI_API_KEY = "test-key";

import {
  extractTripIntent,
  inferDays,
  inferDestination,
  validateAgainstIntent,
  repairTripDates,
  buildClarification,
  readClarificationAnswers,
  resolvedDestination,
  minStopsForDay,
  openDestinationIdeas,
  inferPreferenceCues,
  textNamesAPlace,
  continentOnlyAsk,
  needsHolidayDates,
  modeFromAsk,
  extractNumericDateRange,
  isPlaceDiscoveryAsk,
  isUnparseableAsk,
  isGibberishToken,
  inferScheduleConstraints,
  easterSundayMs,
  resolveComputableHoliday,
  requestedRoutePlaces,
  asksForIslandHop,
  explicitCityStays,
} from "../lib/tripIntent.js";
import {
  dedupeStops,
  buildCityPlanItems,
  cleanMixedScriptTitle,
  normalizeVenueName,
  mergeShortBases,
  planTravelLeg,
  shiftStopsAfterTravel,
  addDayTripTravel,
  dropExtraDinners,
  dropExtraLunches,
  dropStrayHotels,
  applyArrivalModes,
  applyScheduleConstraints,
  repairMealCategories,
  dropOneNightHotels,
  trustHolidayGuess,
  isPlaceholderDestination,
  ensureRequestedPlaces,
  dropOffBaseStops,
  ensureBaseLegs,
  alignHotelTitles,
  ensureHotelCoverage,
  repairLegDestinations,
  applyExplicitCityStays,
  applyTrustedHolidayDates,
  maxBases,
  buildSkeletonSystemPrompt,
  buildSkeletonSchema,
  minNightsPerBase,
  generateDayChunk,
} from "../lib/createTripPipeline.js";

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

test("generic holidays are a question, not a guessed window", () => {
  const text = "I want a 10 day trip for the holidays";
  const i = extractTripIntent(text, TODAY);
  assert.equal(i.days, 10);
  assert.equal(i.startDate, null);
  assert.equal(i.holidayAmbiguous, true);
  assert.equal(i.datesAssumed, false);
  const questions = buildClarification({ intent: i, destination: inferDestination(text) });
  assert.deepEqual(questions.map((q) => q.id), ["destination", "holiday"]);
  assert.ok(questions.length <= 2);
  for (const q of questions) {
    assert.ok(q.prompt);
    assert.ok(Array.isArray(q.options));
    assert.ok(q.options.length >= 2, `${q.id} must offer choices`);
    assert.equal(typeof q.allowsCustom, "boolean");
  }
  const holiday = questions.find((q) => q.id === "holiday");
  assert.ok(holiday.options.some((o) => o.value === "christmas"));
  assert.ok(holiday.options.some((o) => o.value === "thanksgiving"));
});

test("a holiday answer and a destination answer clear the questions", () => {
  const text = "I want a 10 day trip for the holidays";
  const answers = readClarificationAnswers({ holiday: "late_december", destination: "Lisbon" });
  const i = extractTripIntent(text, TODAY, null, answers);
  assert.equal(i.holidayAmbiguous, false);
  assert.equal(i.datesAssumed, true);
  assert.equal(i.holiday, "Late December");
  assert.equal(i.startDate, "2026-12-22");
  assert.equal(i.endDate, "2026-12-31");
  assert.equal(i.days, 10);
  const dest = resolvedDestination(text, answers);
  assert.equal(dest, "Lisbon");
  assert.equal(buildClarification({ intent: i, destination: dest }).length, 0);
});

test("a named holiday with a destination is not a question", () => {
  const text = "Plan a week in Vienna for Christmas";
  const i = extractTripIntent(text, TODAY);
  assert.equal(i.holidayAmbiguous, false);
  assert.equal(i.holiday, "Christmas");
  assert.equal(i.datesAssumed, true);
  assert.equal(i.days, 7);
  assert.equal(inferDestination(text), "Vienna");
  assert.equal(buildClarification({ intent: i, destination: inferDestination(text) }).length, 0);
});

test("stated days that disagree with a date range ask which to use", () => {
  const text = "5 days in Rome from Dec 23-30";
  const i = extractTripIntent(text, TODAY);
  assert.equal(i.lengthConflict.stated, 5);
  assert.equal(i.lengthConflict.span, 8);
  assert.equal(inferDestination(text), "Rome");
  assert.deepEqual(
    buildClarification({ intent: i, destination: "Rome" }).map((q) => q.id),
    ["length"]
  );
  const useDates = extractTripIntent(text, TODAY, null, { length: "use_dates" });
  assert.equal(useDates.lengthConflict, null);
  assert.equal(useDates.days, 8);
  assert.equal(useDates.endDate, "2026-12-30");
  const useLength = extractTripIntent(text, TODAY, null, { length: "use_length" });
  assert.equal(useLength.days, 5);
  assert.equal(useLength.startDate, "2026-12-23");
  assert.equal(useLength.endDate, "2026-12-27");
});

test("eval prompts: Italy over the holidays asks which holiday; somewhere warm is ideas", () => {
  const italy = "10 days in Italy over the holidays, we love food";
  const italyIntent = extractTripIntent(italy, TODAY);
  assert.equal(inferDestination(italy), "Italy");
  assert.equal(italyIntent.holidayAmbiguous, true);
  assert.deepEqual(
    buildClarification({ intent: italyIntent, destination: "Italy", text: italy }).map((q) => q.id),
    ["holiday"]
  );
  const warm = "I want a 10 day trip for the holidays, somewhere warm";
  assert.equal(inferDestination(warm), null);
  assert.deepEqual(inferPreferenceCues(warm), ["warm"]);
  const ideas = openDestinationIdeas({ text: warm });
  assert.equal(ideas.open, true);
  assert.deepEqual(ideas.cues, ["warm"]);
  // The cue is the answer. Don't ask "where?" and drop "warm".
  assert.equal(buildClarification({ intent: extractTripIntent(warm, TODAY), destination: null, text: warm }).some((q) => q.id === "destination"), false);
});

test("arrival and departure days use a lighter minimum and still count", () => {
  assert.equal(minStopsForDay({ pace: "balanced" }, 0, 14), 2);
  assert.equal(minStopsForDay({ pace: "balanced" }, 13, 14), 2);
  assert.equal(minStopsForDay({ pace: "balanced" }, 6, 14), 3);
  assert.equal(minStopsForDay({ pace: "relaxed" }, 0, 10), 2);
  assert.equal(minStopsForDay({ pace: "packed" }, 3, 8), 4);
  const stop = (d) => ({ kind: "activity", category: "bar", dayIndex: d, title: `Stop ${d}` });
  const items = [
    { kind: "activity", category: "hotel", dayIndex: 0, title: "Stay" },
    stop(0),
  ];
  for (let d = 1; d < 13; d++) items.push(stop(d), stop(d), stop(d));
  items.push(stop(13));
  const v = validateAgainstIntent(items, { days: 14, pace: "balanced" }, 14);
  assert.deepEqual(v.thinDays, [0, 13]);
  assert.deepEqual(v.emptyDays, []);
  assert.equal(v.ok, false);
  const travel = { kind: "activity", category: "other", dayIndex: 13, title: "Train to Athens" };
  const withTravel = validateAgainstIntent([...items, travel], { days: 14, pace: "balanced" }, 14);
  assert.deepEqual(withTravel.thinDays, [0, 13]);
});

test("duplicate venues collapse by name and by pin, and the day is left short", () => {
  const stop = (day, title, lat) => ({
    kind: "activity", category: "attraction", dayIndex: day, title, latitude: lat, longitude: 16.37,
  });
  const items = [
    stop(2, "St. Stephen's Cathedral", 48.208),
    stop(4, "St. Stephen's", 48.208),
    stop(5, "Spanish Steps", 41.906),
    stop(9, "The Spanish Steps", 41.906),
    stop(1, "Place des Vosges", 48.856),
    stop(7, "place des vosges", 48.855),
    stop(0, "Cafe A", 48.2),
    stop(0, "Lunch A", 48.21),
    { kind: "activity", category: "hotel", dayIndex: 0, title: "Stay in Vienna" },
    { kind: "activity", category: "transport", dayIndex: 4, title: "Travel to Salzburg" },
  ];
  const { items: kept, droppedDays } = dedupeStops(items);
  const titles = kept.filter((i) => i.category === "attraction").map((i) => normalizeVenueName(i.title));
  assert.equal(titles.filter((t) => t.includes("spanish")).length, 1);
  assert.equal(titles.filter((t) => t.includes("vosges")).length, 1);
  assert.equal(titles.filter((t) => t.includes("stephen") || t.includes("stephans")).length, 1);
  assert.ok(kept.some((i) => i.category === "hotel"));
  assert.ok(kept.some((i) => i.category === "transport"));
  assert.ok(droppedDays.includes(4) || droppedDays.includes(9));
  const unlocated = dedupeStops([
    { kind: "activity", category: "cafe", dayIndex: 0, title: "Cafe A", latitude: null, longitude: null },
    { kind: "activity", category: "restaurant", dayIndex: 1, title: "Lunch B", latitude: null, longitude: null },
  ]);
  assert.equal(unlocated.items.length, 2);
  const duomo = dedupeStops([
    { kind: "activity", category: "attraction", dayIndex: 2, title: "Milan Cathedral", location: "Piazza del Duomo, Milan" },
    { kind: "activity", category: "attraction", dayIndex: 8, title: "Piazza del Duomo", location: "Milan" },
    { kind: "activity", category: "attraction", dayIndex: 3, title: "Duomo di Milano", location: "Milan" },
    { kind: "activity", category: "attraction", dayIndex: 4, title: "Seville Cathedral", location: "Seville" },
    { kind: "activity", category: "attraction", dayIndex: 5, title: "Piazza del Duomo", location: "Milan" },
  ]);
  const duomoTitles = duomo.items.map((i) => i.title);
  assert.equal(duomoTitles.filter((t) => /duomo|milan cathedral/i.test(t)).length, 1);
  assert.ok(duomoTitles.includes("Seville Cathedral"));
  const bare = dedupeStops([
    { kind: "activity", category: "attraction", dayIndex: 0, title: "Milan Cathedral" },
    { kind: "activity", category: "attraction", dayIndex: 1, title: "Piazza del Duomo" },
  ]);
  assert.equal(bare.items.length, 1);
});

test("mixed-script garbage in a name is dropped, a real side is kept", () => {
  assert.equal(cleanMixedScriptTitle("Gargiレー / Garfinkel's"), "Garfinkel's");
  assert.equal(cleanMixedScriptTitle("Gargiレー"), "");
  assert.equal(cleanMixedScriptTitle("Café de la Paix"), "Café de la Paix");
  assert.equal(cleanMixedScriptTitle("浅草寺"), "浅草寺");
});

test("multi-city spans get a named stay per city and a timed travel leg", () => {
  const dayPlans = [
    ...Array.from({ length: 4 }, () => ({ city: "Madrid" })),
    ...Array.from({ length: 3 }, () => ({ city: "Seville" })),
    ...Array.from({ length: 3 }, () => ({ city: "Barcelona" })),
  ];
  dayPlans[4] = { ...dayPlans[4], arriveBy: "train" };
  dayPlans[7] = { ...dayPlans[7], arriveBy: "flight" };
  const { spans, items } = buildCityPlanItems({
    dayPlans,
    dayCount: 10,
    fallbackCity: "Spain",
    chunkHotels: [
      { dayIndex: 0, title: "Hotel Palace", location: "Centro, Madrid", latitude: 40.4168, longitude: -3.7038, category: "hotel" },
      { dayIndex: 4, title: "Hotel Alfonso XIII", location: "Seville", latitude: 37.3891, longitude: -5.9845, category: "hotel" },
      { dayIndex: 7, title: "Hotel Neri", location: "Barcelona", latitude: 41.3874, longitude: 2.1686, category: "hotel" },
    ],
  });
  assert.deepEqual(spans.map((s) => s.city), ["Madrid", "Seville", "Barcelona"]);
  const hotels = items.filter((i) => i.category === "hotel");
  assert.deepEqual(hotels.map((h) => [h.title, h.dayIndex]), [
    ["Hotel Palace", 0],
    ["Hotel Alfonso XIII", 4],
    ["Hotel Neri", 7],
  ]);
  assert.match(hotels[0].notes, /^Base for days 1-4\.$/);
  assert.match(hotels[1].notes, /^Base for days 5-7\.$/);
  const travel = items.filter((i) => i.kind === "flight" || /^(?:Train|Drive|Flight) to /.test(i.title));
  assert.deepEqual(travel.map((t) => [t.title, t.dayIndex]), [
    ["Train to Seville", 4],
    ["Flight to Barcelona", 7],
  ]);
  assert.equal(travel[0].kind, "activity");
  assert.equal(travel[0].category, "other");
  assert.equal(travel[0].startTime, "08:00");
  assert.notEqual(travel[0].endTime, "11:00");
  assert.equal(travel[1].kind, "flight");
  assert.equal(travel[1].flightFromCode, "Seville");
  assert.equal(travel[1].flightToCode, "Barcelona");
  assert.notEqual(travel[1].location, "Seville to Barcelona");
  assert.equal(travel[1].location, "");
  const fallback = buildCityPlanItems({
    dayPlans: [{ city: "Madrid" }, { city: "Madrid" }, { city: "Madrid" }, { city: "Bilbao" }],
    dayCount: 4,
    fallbackCity: "Spain",
  });
  const stays = fallback.items.filter((i) => i.category === "hotel");
  assert.equal(stays[0].title, "Stay in Madrid");
  assert.match(stays[0].notes, /^Base for days 1-3\.$/);
  assert.equal(stays[1].title, "Stay in Bilbao");
  assert.match(stays[1].notes, /^Base for day 4\.$/);
  const back = buildCityPlanItems({
    dayPlans: [{ city: "Tokyo" }, { city: "Kyoto" }, { city: "Tokyo" }],
    dayCount: 3,
    fallbackCity: "Japan",
  });
  assert.equal(back.items.filter((i) => i.category === "hotel").length, 3);
  assert.equal(back.items.filter((i) => i.title === "Travel to Tokyo").length, 1);
  const unstated = buildCityPlanItems({
    dayPlans: [
      { city: "Madrid" },
      { city: "Madrid" },
      { city: "Seville" },
    ],
    dayCount: 3,
    fallbackCity: "Spain",
    chunkHotels: [
      { dayIndex: 0, title: "Hotel Palace", location: "Madrid", latitude: 40.42, longitude: -3.7, category: "hotel" },
      { dayIndex: 2, title: "Hotel Alfonso XIII", location: "Seville", latitude: 37.39, longitude: -5.98, category: "hotel" },
    ],
  });
  const open = unstated.items.find((i) => / to Seville$/.test(i.title));
  assert.equal(open.title, "Travel to Seville");
  assert.equal(open.kind, "activity");
  assert.notEqual(open.endTime, "10:00");
});

test("one-night bases fold into the neighbor; a two-night stay and a return night stay", () => {
  const merged = mergeShortBases([
    { city: "Tokyo", anchors: ["Senso-ji"] },
    { city: "Tokyo", anchors: ["teamLab"] },
    { city: "Nara", anchors: ["Todai-ji"] },
    { city: "Kyoto", anchors: ["Fushimi"] },
    { city: "Kyoto", anchors: ["Arashiyama"] },
    { city: "Hakone", anchors: ["Lake Ashi"] },
    { city: "Hakone", anchors: ["Onsen"] },
  ]);
  assert.equal(merged[2].city, "Tokyo");
  assert.equal(merged[2].dayTrip, "Nara");
  assert.deepEqual(merged[2].anchors, ["Todai-ji"]);
  assert.equal(merged[3].city, "Kyoto");
  assert.equal(merged[5].city, "Hakone");
  const back = mergeShortBases([
    { city: "Tokyo", anchors: [] },
    { city: "Tokyo", anchors: [] },
    { city: "Kyoto", anchors: [] },
    { city: "Kyoto", anchors: [] },
    { city: "Tokyo", anchors: [] },
  ]);
  assert.equal(back[0].city, "Tokyo");
  assert.equal(back[4].city, "Tokyo");
  const arrival = mergeShortBases([
    { city: "Tokyo", anchors: ["Senso-ji"] },
    { city: "Kyoto", anchors: ["Fushimi"] },
    { city: "Kyoto", anchors: ["Arashiyama"] },
  ]);
  assert.equal(arrival[0].city, "Kyoto");
  assert.equal(arrival[0].dayTrip, "Tokyo");
  assert.equal(arrival[1].city, "Kyoto");
  assert.match(buildSkeletonSystemPrompt({ dayCount: 14, pace: "balanced" }), /at least 3 nights/);
  assert.equal(minNightsPerBase("relaxed"), 4);
  assert.equal(minNightsPerBase("packed"), 2);
});

test("travel duration follows distance, and the leg pushes that day's stops", () => {
  const unknown = planTravelLeg("Madrid", "Seville", null, null);
  assert.equal(unknown.mode, "travel");
  assert.equal(unknown.title, "Travel to Seville");
  assert.equal(unknown.startTime, "08:00");
  assert.equal(unknown.endTime, "10:00");
  assert.equal(unknown.category, "other");
  const noMode = planTravelLeg("Athens", "Naxos", { latitude: 37.98, longitude: 23.73 }, { latitude: 37.1, longitude: 25.38 });
  assert.equal(noMode.mode, "travel");
  assert.equal(noMode.title, "Travel to Naxos");
  assert.ok(noMode.minutes > 45);
  const mountain = planTravelLeg("Vail", "Denver", { latitude: 39.64, longitude: -106.37 }, { latitude: 39.74, longitude: -104.99 });
  assert.equal(mountain.mode, "travel");
  assert.equal(mountain.title, "Travel to Denver");
  const asked = planTravelLeg("Madrid", "Seville", { latitude: 40.42, longitude: -3.7 }, { latitude: 37.39, longitude: -5.98 }, { mode: "bus" });
  assert.equal(asked.mode, "bus");
  assert.equal(asked.title, "Bus to Seville");
  const ferry = planTravelLeg("Athens", "Naxos", { latitude: 37.98, longitude: 23.73 }, { latitude: 37.1, longitude: 25.38 }, { mode: "ferry" });
  assert.equal(ferry.mode, "ferry");
  assert.equal(ferry.title, "Ferry to Naxos");
  const honored = planTravelLeg("Athens", "Santorini", { latitude: 37.98, longitude: 23.73 }, { latitude: 36.39, longitude: 25.46 }, { mode: "train" });
  assert.equal(honored.mode, "train");
  const invalid = planTravelLeg("Madrid", "Seville", null, null, { mode: "camel" });
  assert.equal(invalid.mode, "travel");
  const hop = planTravelLeg(
    "Kyoto",
    "Nara",
    { latitude: 35.0, longitude: 135.0 },
    { latitude: 35.05, longitude: 135.0 },
    { purpose: "dayTrip" }
  );
  assert.equal(hop.mode, "transit");
  assert.equal(hop.title, "Transit to Nara");
  assert.ok(hop.minutes >= 15 && hop.minutes < 120);
  assert.equal(
    planTravelLeg("Kyoto", "Nara", { latitude: 35.0, longitude: 135.0 }, { latitude: 35.004, longitude: 135.0 }, { purpose: "dayTrip" }),
    null
  );
  assert.equal(planTravelLeg("Kyoto", "Nara", null, null, { purpose: "dayTrip" }), null);
  const far = planTravelLeg(
    "Madrid",
    "New York",
    { latitude: 40.4, longitude: -3.7 },
    { latitude: 40.7, longitude: -74 },
    { mode: "flight" }
  );
  assert.equal(far.mode, "flight");
  assert.equal(far.kind, "flight");
  assert.equal(far.title, "Flight to New York");
  assert.ok(far.minutes >= 150);
  const farUnstated = planTravelLeg(
    "Madrid",
    "New York",
    { latitude: 40.4, longitude: -3.7 },
    { latitude: 40.7, longitude: -74 }
  );
  assert.equal(farUnstated.mode, "travel");
  assert.equal(farUnstated.kind, "activity");
  const shifted = shiftStopsAfterTravel([
    { kind: "flight", dayIndex: 1, title: "Flight to Lima", startTime: "08:00", endTime: "13:00" },
    { kind: "activity", category: "museum", dayIndex: 1, title: "Larco", startTime: "09:00", endTime: "11:00" },
    { kind: "activity", category: "restaurant", dayIndex: 1, title: "Lunch", startTime: "12:30", endTime: "13:30" },
    { kind: "activity", category: "cafe", dayIndex: 0, title: "Cafe", startTime: "09:00", endTime: "10:00" },
  ]);
  assert.equal(shifted.find((i) => i.title === "Cafe").startTime, "09:00");
  const larco = shifted.find((i) => i.title === "Larco");
  assert.equal(larco.startTime, "13:15");
  const lunch = shifted.find((i) => i.title === "Lunch");
  assert.ok(lunch.startTime >= "15:15");
});

test("placeholder stays and missing meals fail satisfied; a named hotel with both meals does not", () => {
  const day = (d) => [
    { kind: "activity", category: "cafe", dayIndex: d, title: `Cafe ${d}`, startTime: "09:00", endTime: "10:00" },
    { kind: "activity", category: "restaurant", dayIndex: d, title: `Lunch ${d}`, startTime: "12:30", endTime: "13:30" },
    { kind: "activity", category: "restaurant", dayIndex: d, title: `Dinner ${d}`, startTime: "19:30", endTime: "21:00" },
    { kind: "activity", category: "attraction", dayIndex: d, title: `Sight ${d}`, startTime: "15:00", endTime: "16:30" },
  ];
  const named = [
    { kind: "activity", category: "hotel", dayIndex: 0, title: "Hotel Palace" },
    ...day(0), ...day(1), ...day(2), ...day(3),
  ];
  assert.equal(validateAgainstIntent(named, { days: 4, pace: "balanced" }, 4).ok, true);
  const placeholder = named.map((i) => (i.title === "Hotel Palace" ? { ...i, title: "Stay in Madrid" } : i));
  const missingName = validateAgainstIntent(placeholder, { days: 4, pace: "balanced" }, 4);
  assert.equal(missingName.ok, false);
  assert.ok(missingName.issues.some((issue) => /placeholder/i.test(issue)));
  const noLunch = named.filter((i) => !/Lunch [12]/.test(i.title));
  const meals = validateAgainstIntent(noLunch, { days: 4, pace: "balanced" }, 4);
  assert.deepEqual(meals.mealDays, [1, 2]);
  assert.equal(meals.ok, false);
  const relaxed = validateAgainstIntent(noLunch, { days: 4, pace: "relaxed" }, 4);
  assert.deepEqual(relaxed.mealDays, []);
  assert.equal(relaxed.ok, true);
  const arriving = [
    ...noLunch,
    { kind: "activity", category: "other", dayIndex: 3, title: "Train to Salzburg", startTime: "08:00", endTime: "10:30" },
  ];
  const skipped = validateAgainstIntent(arriving, { days: 4, pace: "balanced" }, 4);
  // The last day is the only edge that has the train. The day before it is a full day.
  assert.deepEqual(skipped.mealDays, [1, 2]);
});

test("a far anchor gets an outbound and a return; a nearby stop does not", () => {
  const hotel = { kind: "activity", category: "hotel", dayIndex: 0, title: "Hotel Alfonso", location: "Seville", latitude: 37.39, longitude: -5.99 };
  const near = { kind: "activity", category: "attraction", dayIndex: 6, title: "Alcazar", latitude: 37.383, longitude: -5.991, startTime: "10:00", endTime: "12:00" };
  const far = { kind: "activity", category: "attraction", dayIndex: 6, title: "Alhambra", location: "Granada", latitude: 37.39, longitude: -4.85, startTime: "11:00", endTime: "13:00" };
  const lunch = { kind: "activity", category: "restaurant", dayIndex: 6, title: "Lunch", startTime: "12:30", endTime: "13:30" };
  const dinner = { kind: "activity", category: "restaurant", dayIndex: 6, title: "Dinner", startTime: "19:30", endTime: "21:00" };
  const plans = Array.from({ length: 7 }, () => ({ city: "Seville", anchors: [] }));
  plans[6] = { city: "Seville", anchors: ["Alhambra"], dayTrip: "Granada", dayTripBy: "drive" };
  const quiet = addDayTripTravel([hotel, near, lunch, dinner], plans);
  assert.equal(quiet.filter((i) => isTravelTitle(i.title)).length, 0);
  const trip = shiftStopsAfterTravel(addDayTripTravel([hotel, far, lunch, dinner], plans));
  const titles = trip.filter((i) => i.dayIndex === 6 && isTravelTitle(i.title)).map((i) => i.title);
  assert.deepEqual(titles, ["Drive to Granada", "Drive to Seville"]);
  const outbound = trip.find((i) => i.title === "Drive to Granada");
  const back = trip.find((i) => i.title === "Drive to Seville");
  assert.equal(outbound.startTime, "08:00");
  assert.ok(outbound.notes.includes("Long for a day trip"));
  assert.ok(back.startTime > outbound.endTime);
  const alhambra = trip.find((i) => i.title === "Alhambra");
  assert.ok(alhambra.startTime >= outbound.endTime);
  assert.ok(alhambra.endTime <= back.startTime);
  const evening = trip.find((i) => i.title === "Dinner");
  assert.ok(evening.startTime >= back.endTime);
});

function isTravelTitle(title) {
  return /^(?:Train|Bus|Drive|Flight|Ferry|Travel) to /.test(title);
}

test("a same-day sub-site within 300m collapses, and a day keeps one dinner", () => {
  const site = { latitude: 37.9715, longitude: 23.7267 };
  const part = { latitude: 37.9717, longitude: 23.7264 };
  const { items } = dedupeStops([
    { kind: "activity", category: "attraction", dayIndex: 2, title: "Acropolis", ...site },
    { kind: "activity", category: "attraction", dayIndex: 2, title: "Parthenon", ...part, parentSite: "Acropolis" },
    { kind: "activity", category: "restaurant", dayIndex: 2, title: "Dinner by the Acropolis", startTime: "19:00", ...part },
    { kind: "activity", category: "restaurant", dayIndex: 2, title: "Dinner in Plaka", startTime: "21:00" },
  ]);
  assert.equal(items.filter((i) => i.title === "Acropolis").length, 1);
  assert.equal(items.filter((i) => i.title === "Parthenon").length, 0);
  assert.equal(items.filter((i) => i.title === "Dinner by the Acropolis").length, 1);
  const unnamed = dedupeStops([
    { kind: "activity", category: "attraction", dayIndex: 2, title: "Acropolis", ...site },
    { kind: "activity", category: "attraction", dayIndex: 2, title: "Parthenon", ...part },
  ]);
  assert.equal(unnamed.items.length, 2);
  const embedded = dedupeStops([
    { kind: "activity", category: "attraction", dayIndex: 1, title: "City Archives", latitude: 48.2, longitude: 16.37 },
    { kind: "activity", category: "attraction", dayIndex: 1, title: "City Archives Reading Room", latitude: 48.2014, longitude: 16.37 },
  ]);
  assert.deepEqual(embedded.items.map((i) => i.title), ["City Archives"]);
  const sibling = dedupeStops([
    { kind: "activity", category: "attraction", dayIndex: 1, title: "Bay", latitude: 48.2, longitude: 16.37 },
    { kind: "activity", category: "museum", dayIndex: 1, title: "Bay Museum", latitude: 48.2014, longitude: 16.37 },
  ]);
  assert.equal(sibling.items.length, 2);
  const distant = dedupeStops([
    { kind: "activity", category: "attraction", dayIndex: 1, title: "City Archives", latitude: 48.2, longitude: 16.37 },
    { kind: "activity", category: "attraction", dayIndex: 1, title: "City Archives Reading Room", latitude: 48.25, longitude: 16.37, parentSite: "City Archives" },
  ]);
  assert.equal(distant.items.length, 2);
  const otherDay = dedupeStops([
    { kind: "activity", category: "attraction", dayIndex: 2, title: "Acropolis", ...site },
    { kind: "activity", category: "attraction", dayIndex: 4, title: "Parthenon", ...part, parentSite: "Acropolis" },
  ]);
  assert.equal(otherDay.items.length, 2);
  const dinners = dropExtraDinners(items).filter((i) => /dinner/i.test(i.title));
  assert.equal(dinners.length, 1);
  assert.equal(dinners[0].title, "Dinner by the Acropolis");
});

test("skeleton requires a travel mode and does not name places", () => {
  const prompt = buildSkeletonSystemPrompt({ dayCount: 14, pace: "balanced" });
  assert.match(prompt, /water crossing/);
  assert.match(prompt, /never train/);
  assert.match(prompt, /2 hours each way/);
  assert.doesNotMatch(prompt, /\b(?:naxos|santorini|crete|vail|breckenridge|aspen|kyoto|hakone|bratislava|vienna|melk)\b/i);
  const schema = buildSkeletonSchema();
  assert.deepEqual(schema.properties.days.items.required.sort(), ["arriveBy", "city", "dayTripBy"]);
  assert.deepEqual(schema.properties.days.items.properties.arriveBy.enum, ["ferry", "flight", "train", "drive", "bus", "walk", "transit"]);
  assert.deepEqual(schema.properties.days.items.properties.dayTripBy.enum, ["ferry", "flight", "train", "drive", "bus", "walk", "transit"]);
  assert.equal(schema.properties.days.minItems, undefined);
});

test("10 days Rome Dec 22-31 is an exact dated trip", () => {
  const text = "10 days Rome Dec 22-31";
  const i = extractTripIntent(text, TODAY);
  assert.equal(inferDestination(text), "Rome");
  assert.equal(i.days, 10);
  assert.equal(i.startDate, "2026-12-22");
  assert.equal(i.endDate, "2026-12-31");
  assert.equal(i.datesAssumed, false);
  assert.equal(i.lengthConflict, null);
  assert.equal(i.holidayAmbiguous, false);
  assert.equal(buildClarification({ intent: i, destination: "Rome" }).length, 0);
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
function stubPipeline({ skeleton, single, failChunkOnce = false, dropDays = [], thinDays = [] }) {
  const calls = [];
  let failed = false;
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    const props = body.generationConfig.responseSchema.properties;
    let out;
    // Skeleton is { tripName, destination, days } — no items, no intent.
    if (props.days && !props.items) {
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
      if (Array.isArray(msg.hotelsRequested)) {
        for (const h of msg.hotelsRequested) {
          items.push(stop(h.dayIndex, "hotel", `Hotel ${h.city}`, null, null));
        }
      }
      for (const d of days) {
        if (days.length > 1 && dropDays.includes(d)) continue;
        if (days.length > 1 && thinDays.includes(d)) {
          items.push(stop(d, "bar", `Only ${d}`, "20:00", "21:00"));
          continue;
        }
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

test("handler: explicit 10 days Rome Dec 22-31 is one itinerary of exactly 10 days", async () => {
  const calls = stubPipeline({ skeleton: SKELETON(10) });
  const res = makeRes();
  await handler({ method: "POST", headers: {}, body: { mode: "create_trip", text: "10 days Rome Dec 22-31" } }, res);
  assert.equal(res.statusCode, 200);
  assert.notEqual(res.payload.mode, "clarify");
  assert.equal(res.payload.routing.isRecommendation, false);
  assert.equal(res.payload.routing.deliverable, "full_itinerary");
  assert.deepEqual(calls.map((c) => c.kind), ["skeleton", "chunk", "chunk", "chunk"]);
  assert.deepEqual(calls[1].days, [0, 1, 2, 3]);
  assert.deepEqual(calls[2].days, [4, 5, 6]);
  assert.deepEqual(calls[3].days, [7, 8, 9]);
  assert.equal(calls[0].body.generationConfig.thinkingConfig.thinkingLevel, "minimal");
  assert.equal(calls[0].body.generationConfig.maxOutputTokens, 1024);
  const skProps = Object.keys(calls[0].body.generationConfig.responseSchema.properties);
  assert.deepEqual(skProps.sort(), ["days", "destination", "holidayConfidence", "holidayEnd", "holidayStart", "tripName"]);
  for (const c of calls.slice(1)) assert.equal(c.body.generationConfig.thinkingConfig.thinkingLevel, "low");
  const { trip, tripIntent, items } = res.payload;
  assert.match(trip.startDate, /-12-22$/);
  assert.match(trip.endDate, /-12-31$/);
  assert.equal((Date.parse(trip.endDate) - Date.parse(trip.startDate)) / 86400000 + 1, 10);
  assert.equal(tripIntent.days, 10);
  assert.equal(tripIntent.datesAssumed, false);
  assert.equal(tripIntent.satisfied, true);
  // every day 0..9 has 3 stops, hotel on day 0, wire format keeps the old fields
  for (let d = 0; d < 10; d++) {
    assert.equal(items.filter((i) => i.kind === "activity" && i.category !== "hotel" && i.dayIndex === d).length, 3);
  }
  const hotel = items.find((i) => i.category === "hotel");
  assert.ok(hotel);
  assert.match(hotel.title, /^Hotel /);
  assert.doesNotMatch(hotel.title, /^Stay in\b/);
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

test("handler: discovery stays destination ideas even when requireItinerary is set", async () => {
  const single = {
    intent: "destination_discovery",
    clarificationNeeded: false,
    clarificationPrompt: "",
    trip: { name: "", destination: "", isDatesSet: false, startDate: null, endDate: null, unscheduledDaysCount: 1, summary: "", confidence: 0.5 },
    items: [stop(0, "other", "Lisbon", null, null), stop(0, "other", "Seville", null, null)],
  };
  for (const requireItinerary of [true, false]) {
    const calls = stubPipeline({ single });
    const res = makeRes();
    await handler(
      { method: "POST", headers: {}, body: { mode: "create_trip", requireItinerary, text: "where should we go for the holidays, 10 days" } },
      res
    );
    assert.equal(res.statusCode, 200, `requireItinerary=${requireItinerary}`);
    assert.notEqual(res.payload.mode, "clarify");
    assert.equal(res.payload.routing.isRecommendation, true);
    assert.equal(res.payload.routing.deliverable, "destinations");
    assert.ok(res.payload.items.length >= 1);
    assert.ok(res.payload.items.every((i) => i.kind === "place"));
    assert.ok(calls.length >= 1);
    assert.ok(calls.every((c) => c.kind === "single"));
  }
});

test("handler: ambiguous holiday asks instead of guessing, and answers are merged", async () => {
  const calls = stubPipeline({ skeleton: SKELETON(10) });
  const res = makeRes();
  await handler(
      { method: "POST", headers: {}, body: { mode: "create_trip", requireItinerary: true, text: "I want a 10 day trip for the holidays" } },
    res
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.mode, "clarify");
  assert.equal(calls.length, 0);
  assert.ok(res.payload.questions.length >= 1 && res.payload.questions.length <= 2);
  assert.deepEqual(res.payload.questions.map((q) => q.id).sort(), ["destination", "holiday"]);
  assert.equal(res.payload.partialIntent.days, 10);
  assert.equal(res.payload.partialIntent.destination, null);
  assert.equal(res.payload.partialIntent.holidayAmbiguous, true);

  const planned = makeRes();
  const plannedCalls = stubPipeline({ skeleton: SKELETON(10) });
  await handler(
    {
      method: "POST",
      headers: {},
      body: {
        mode: "create_trip",
        text: "I want a 10 day trip for the holidays",
        clarificationAnswers: { holiday: "late_december", destination: "Lisbon" },
      },
    },
    planned
  );
  assert.equal(planned.statusCode, 200);
  assert.notEqual(planned.payload.mode, "clarify");
  assert.equal(planned.payload.routing.deliverable, "full_itinerary");
  assert.equal(planned.payload.tripIntent.days, 10);
  assert.equal(planned.payload.tripIntent.datesAssumed, true);
  assert.match(planned.payload.trip.startDate, /-12-22$/);
  assert.equal(
    (Date.parse(planned.payload.trip.endDate) - Date.parse(planned.payload.trip.startDate)) / 86400000 + 1,
    10
  );
  assert.equal(plannedCalls[0].kind, "skeleton");
});

test("handler: conflicting length and dates clarify instead of picking one", async () => {
  const calls = stubPipeline({ skeleton: SKELETON(8) });
  const res = makeRes();
  await handler(
      { method: "POST", headers: {}, body: { mode: "create_trip", requireItinerary: true, text: "5 days in Rome from Dec 23-30" } },
    res
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.mode, "clarify");
  assert.equal(calls.length, 0);
  assert.deepEqual(res.payload.questions.map((q) => q.id), ["length"]);
  assert.equal(res.payload.partialIntent.destination, "Rome");
  assert.equal(res.payload.partialIntent.lengthConflict.stated, 5);
  assert.equal(res.payload.partialIntent.lengthConflict.span, 8);
  assert.ok(res.payload.questions[0].options.length >= 2);
});

test("handler: a one-stop last day is repaired and satisfied only after it clears the minimum", async () => {
  const calls = stubPipeline({ skeleton: SKELETON(10), thinDays: [9] });
  const res = makeRes();
  await handler({ method: "POST", headers: {}, body: { mode: "create_trip", text: "10 days Rome Dec 22-31" } }, res);
  assert.equal(res.statusCode, 200);
  assert.ok(calls.some((c) => c.kind === "chunk" && c.days.length === 1 && c.days[0] === 9));
  const last = res.payload.items.filter(
    (i) => i.kind === "activity" && i.category !== "hotel" && i.category !== "transport" && i.dayIndex === 9
  );
  assert.ok(last.length >= 2);
  assert.equal(res.payload.tripIntent.satisfied, true);
});

test("handler: somewhere warm returns destination ideas and keeps the cue", async () => {
  const single = {
    intent: "destination_discovery",
    clarificationNeeded: false,
    clarificationPrompt: "",
    trip: { name: "Warm holidays", destination: "", isDatesSet: false, startDate: null, endDate: null, unscheduledDaysCount: 1, summary: "", confidence: 0.5 },
    items: [stop(0, "other", "Canary Islands", null, null), stop(0, "beach", "Phuket", null, null)],
  };
  const calls = stubPipeline({ single });
  const res = makeRes();
  await handler(
    { method: "POST", headers: {}, body: { mode: "create_trip", text: "I want a 10 day trip for the holidays, somewhere warm" } },
    res
  );
  assert.equal(res.statusCode, 200);
  assert.notEqual(res.payload.mode, "clarify");
  assert.equal(res.payload.routing.deliverable, "destinations");
  assert.equal(res.payload.routing.isRecommendation, true);
  assert.ok(res.payload.items.every((i) => i.kind === "place"));
  const msg = calls[0].body.contents[0].parts[0].text;
  assert.match(msg, /warm/i);
  assert.match(msg, /late December/);
  const itemSchema = calls[0].body.generationConfig.responseSchema.properties.items;
  assert.equal(itemSchema.minItems, undefined);
  assert.equal(itemSchema.items.properties.category.enum, undefined);
});

test("handler: multi-city skeleton assigns a stay per city, a travel leg, and per-chunk exclusions", async () => {
  const skeleton = SKELETON(6, {
    days: [
      { city: "Madrid", anchors: ["Prado"] },
      { city: "Madrid", anchors: ["Retiro"] },
      { city: "Madrid", anchors: ["Plaza Mayor"] },
      { city: "Seville", anchors: ["Alcazar"] },
      { city: "Seville", anchors: ["Cathedral of Seville"] },
      { city: "Barcelona", anchors: ["Sagrada Familia"] },
    ],
  });
  const calls = stubPipeline({ skeleton });
  const res = makeRes();
  await handler(
    { method: "POST", headers: {}, body: { mode: "create_trip", text: "Plan a 6 day trip to Spain" } },
    res
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.routing.deliverable, "full_itinerary");
  const titles = res.payload.items.map((i) => i.title);
  assert.ok(titles.includes("Hotel Madrid"));
  assert.ok(titles.includes("Hotel Seville"));
  assert.equal(titles.some((t) => /^Stay in\b/.test(t)), false);
  assert.equal(titles.includes("Hotel Barcelona"), false);
  const madrid = res.payload.items.find((i) => i.title === "Hotel Madrid");
  const seville = res.payload.items.find((i) => i.title === "Hotel Seville");
  assert.match(madrid.notes, /^Base for days 1-3\.$/);
  assert.match(seville.notes, /^Base for days 4-6\.$/);
  const travel = res.payload.items.filter((i) => /^(?:Train|Bus|Drive|Flight|Ferry|Travel|Walk|Transit) to /.test(i.title) || i.kind === "flight");
  assert.deepEqual(travel.map((t) => t.title), ["Travel to Seville"]);
  assert.equal(travel[0].dayIndex, 3);
  assert.ok(travel.every((t) => t.kind === "activity" && t.category === "other"));
  assert.equal(travel[0].startTime, "08:00");
  assert.equal(travel[0].endTime, "10:00");
  assert.equal(res.payload.tripIntent.satisfied, true);
  assert.equal(calls.filter((c) => c.kind === "skeleton").length, 1);
  const chunks = calls.filter((c) => c.kind === "chunk");
  assert.equal(chunks.length, 2);
  const firstMsg = JSON.parse(chunks[0].body.contents[0].parts[0].text);
  const secondMsg = JSON.parse(chunks[1].body.contents[0].parts[0].text);
  assert.ok(firstMsg.doNotUse.includes("Alcazar"));
  assert.ok(firstMsg.doNotUse.includes("Sagrada Familia"));
  assert.ok(!firstMsg.doNotUse.includes("Prado"));
  assert.ok(secondMsg.doNotUse.includes("Prado"));
  assert.deepEqual(firstMsg.days.map((d) => d.anchors[0]), ["Prado", "Retiro", "Plaza Mayor"]);
  assert.deepEqual(firstMsg.hotelsRequested, [{ dayIndex: 0, city: "Madrid" }]);
  assert.deepEqual(secondMsg.hotelsRequested, [{ dayIndex: 3, city: "Seville" }]);
  assert.match(firstMsg.days[1].requirements, /At least 3 timed stops/);
  assert.match(firstMsg.days[1].requirements, /Exactly one lunch/);
  assert.match(firstMsg.days[1].requirements, /exactly one dinner/i);
  assert.match(firstMsg.days[0].requirements, /Lunch is optional/);
  assert.match(firstMsg.days[0].requirements, /named hotel/);
  const daySchema = calls[0].body.generationConfig.responseSchema.properties.days.items;
  assert.ok(daySchema.properties.dayTrip);
  assert.equal(daySchema.required.includes("arriveBy"), true);
  assert.equal(daySchema.required.includes("dayTripBy"), true);
  assert.deepEqual(daySchema.properties.arriveBy.enum, ["ferry", "flight", "train", "drive", "bus", "walk", "transit"]);
  assert.equal(daySchema.properties.arriveBy.nullable, true);
});

test("handler: too many bases are folded locally, without a second skeleton call", async () => {
  const days = [];
  for (const city of ["Lima", "Cusco", "Arequipa", "Puno", "Nazca", "Iquitos"]) {
    days.push({ city, anchors: [`${city} museum`] }, { city, anchors: [`${city} market`] });
  }
  const calls = stubPipeline({ skeleton: SKELETON(12, { days }) });
  const res = makeRes();
  await handler(
    { method: "POST", headers: {}, body: { mode: "create_trip", text: "Plan a 12 day trip to Peru" } },
    res
  );
  assert.equal(res.statusCode, 200);
  assert.equal(calls.filter((c) => c.kind === "skeleton").length, 1);
  assert.equal(res.payload.tripIntent.satisfied, true);
  const hotels = res.payload.items.filter((item) => item.category === "hotel");
  assert.ok(hotels.length <= 4);
  assert.equal(res.payload.items.some((i) => /^Stay in\b/.test(i.title)), false);
});

test("a named place is not a where-question, in any script or date format", () => {
  const named = [
    "bram 2026-08-01 to 2026-08-08",
    "bram 6/1-6/8",
    "qorinth national park for a week",
    "a food tour in bram for 4 days",
    "bram, calder for 5 days",
    "3 days qxz",
    "5 days in 甲市",
    "bram then calder for a week",
  ];
  for (const text of named) {
    assert.equal(textNamesAPlace(text), true, text);
    const intent = extractTripIntent(text, TODAY);
    const questions = buildClarification({ intent, destination: inferDestination(text), text });
    assert.equal(questions.some((q) => q.id === "destination"), false, text);
  }
  assert.equal(textNamesAPlace("I want a 10 day trip for the holidays"), false);
  assert.equal(textNamesAPlace("a week somewhere warm"), false);
  const iso = extractTripIntent("bram 2026-08-01 to 2026-08-08", TODAY);
  assert.equal(iso.startDate, "2027-08-01");
  assert.equal(iso.endDate, "2027-08-08");
  const numeric = extractNumericDateRange("6/1-6/6", TODAY);
  assert.equal(numeric.startDate, "2027-06-01");
  assert.equal(numeric.endDate, "2027-06-06");
});

test("a continent with a duration is ideas; a named route with a cue is an itinerary", () => {
  assert.equal(continentOnlyAsk("a week in Europe"), true);
  assert.equal(continentOnlyAsk("a warm week in Europe"), true);
  assert.equal(textNamesAPlace("a week in Europe"), false);
  assert.equal(continentOnlyAsk("a week in Australia"), false);
  assert.equal(textNamesAPlace("a week in Australia"), true);
  assert.equal(continentOnlyAsk("bram then calder, Europe, for 10 days"), false);
  const ski = "ski bram then calder for 10 days";
  assert.equal(textNamesAPlace(ski), true);
  assert.equal(openDestinationIdeas({ text: ski }).open, false);
  assert.deepEqual(inferPreferenceCues(ski), ["cold"]);
});

test("an unrecognized holiday is dated by the model, and the generic phrase still asks", () => {
  assert.equal(needsHolidayDates("a week in bram over spring break"), "spring break");
  assert.match(needsHolidayDates("easter week in bram"), /easter/i);
  assert.equal(needsHolidayDates("10 days in bram during diwali"), "diwali");
  assert.match(needsHolidayDates("a week in bram around July 4th"), /july 4th/i);
  assert.equal(needsHolidayDates("I want a 10 day trip for the holidays"), null);
  assert.equal(needsHolidayDates("a week in bram for Christmas"), null);
  assert.equal(needsHolidayDates("10 days in bram Dec 22-31"), null);
  const spring = extractTripIntent("a week in bram over spring break", TODAY);
  assert.equal(spring.holidayPhrase, "spring break");
  assert.equal(spring.holidayAmbiguous, false);
  assert.equal(buildClarification({ intent: spring, destination: "bram", text: "a week in bram over spring break" }).length, 0);
  const generic = extractTripIntent("I want a 10 day trip for the holidays", TODAY);
  assert.equal(generic.holidayAmbiguous, true);
  assert.equal(generic.holidayPhrase, null);
});

test("the ask names a mode only when it names one, and a supplied mode wins", () => {
  assert.equal(modeFromAsk("a 6 day road trip through the valley"), "drive");
  assert.equal(modeFromAsk("a week by train"), "train");
  assert.equal(modeFromAsk("fly between the two cities for 5 days"), "flight");
  assert.equal(modeFromAsk("island hop by ferry for a week"), "ferry");
  assert.equal(modeFromAsk("a week by bus"), "bus");
  assert.equal(modeFromAsk("plan a week in bram"), "");
  const hinted = buildCityPlanItems({
    dayPlans: [{ city: "Alder" }, { city: "Alder" }, { city: "Bram" }],
    dayCount: 3,
    fallbackCity: "Alder",
    modeHint: "drive",
  });
  assert.equal(hinted.items.find((i) => /to Bram$/.test(i.title)).title, "Drive to Bram");
  const chosen = buildCityPlanItems({
    dayPlans: [{ city: "Alder" }, { city: "Bram", arriveBy: "ferry" }],
    dayCount: 2,
    fallbackCity: "Alder",
    modeHint: "drive",
  });
  assert.equal(chosen.items.find((i) => /to Bram$/.test(i.title)).title, "Ferry to Bram");
  const blank = buildCityPlanItems({
    dayPlans: [{ city: "Alder" }, { city: "Bram" }],
    dayCount: 2,
    fallbackCity: "Alder",
  });
  assert.equal(blank.items.find((i) => /to Bram$/.test(i.title)).title, "Travel to Bram");
  const filled = applyArrivalModes(
    [{ city: "Alder", arriveBy: "train" }, { city: "Bram", arriveBy: "" }],
    [{ dayIndex: 0, mode: "bus" }, { dayIndex: 1, mode: "bus" }]
  );
  assert.equal(filled[0].arriveBy, "train");
  assert.equal(filled[1].arriveBy, "bus");
});

test("a full middle day needs one lunch even on a city change; extras are dropped", () => {
  const day = (d, { lunch = true, train = false } = {}) => [
    { kind: "activity", category: "cafe", dayIndex: d, title: `Cafe ${d}`, startTime: "09:00", endTime: "10:00" },
    ...(lunch ? [{ kind: "activity", category: "restaurant", dayIndex: d, title: `Lunch ${d}`, startTime: "12:30", endTime: "13:30" }] : []),
    { kind: "activity", category: "restaurant", dayIndex: d, title: `Dinner ${d}`, startTime: "19:30", endTime: "21:00" },
    { kind: "activity", category: "attraction", dayIndex: d, title: `Sight ${d}`, startTime: "15:00", endTime: "16:30" },
    ...(train ? [{ kind: "activity", category: "other", dayIndex: d, title: "Train to Calder", startTime: "08:00", endTime: "10:00" }] : []),
  ];
  const items = [
    { kind: "activity", category: "hotel", dayIndex: 0, title: "Inn Bram" },
    ...[0, 1, 2, 3, 4, 5].flatMap((d) => day(d, { lunch: d !== 2, train: d === 2 })),
  ];
  const gap = validateAgainstIntent(items, { days: 6, pace: "balanced" }, 6);
  assert.deepEqual(gap.mealDays, [2]);
  const evenings = validateAgainstIntent(items, { days: 6, pace: "balanced", schedule: { window: "evenings", nightlife: false } }, 6);
  assert.deepEqual(evenings.mealDays, []);
  const doubled = dropExtraLunches([
    ...items,
    { kind: "activity", category: "restaurant", dayIndex: 1, title: "Second lunch", startTime: "13:30", endTime: "14:30" },
  ]);
  assert.equal(doubled.filter((i) => i.dayIndex === 1 && /lunch/i.test(i.title)).length, 1);
});

test("evenings, business hours, and nightlife are enforced without a new venue", () => {
  const items = [
    { kind: "activity", category: "museum", dayIndex: 1, title: "Morning gallery", startTime: "09:00", endTime: "11:00" },
    { kind: "activity", category: "cafe", dayIndex: 1, title: "Morning coffee", startTime: "08:30", endTime: "09:00" },
    { kind: "activity", category: "restaurant", dayIndex: 1, title: "Lunch", startTime: "12:30", endTime: "13:30" },
    { kind: "activity", category: "restaurant", dayIndex: 1, title: "Dinner", startTime: "19:30", endTime: "21:00" },
    { kind: "activity", category: "bar", dayIndex: 1, title: "Night bar", startTime: "21:30", endTime: "23:00" },
    { kind: "activity", category: "museum", dayIndex: 2, title: "Late museum", startTime: "20:00", endTime: "21:30" },
    { kind: "activity", category: "other", dayIndex: 1, title: "Train to Calder", startTime: "08:00", endTime: "09:30" },
  ];
  const evenings = applyScheduleConstraints(items, { window: "evenings", nightlife: true, noNightlife: false });
  assert.equal(evenings.find((i) => i.title === "Morning gallery"), undefined);
  assert.equal(evenings.find((i) => i.title === "Morning coffee"), undefined);
  assert.equal(evenings.find((i) => i.title === "Lunch"), undefined);
  const dinner = evenings.find((i) => i.title === "Dinner");
  assert.equal(dinner.category, "restaurant");
  assert.equal(dinner.startTime, "19:30");
  const bar = evenings.find((i) => i.title === "Night bar");
  assert.equal(bar.category, "nightlife");
  assert.ok(bar.startTime >= "21:00");
  assert.equal(evenings.find((i) => i.title === "Train to Calder").startTime, "08:00");
  const daytime = applyScheduleConstraints(items, { window: "daytime", nightlife: false });
  assert.equal(daytime.find((i) => i.title === "Late museum").startTime, "16:00");
  assert.equal(daytime.find((i) => i.title === "Morning gallery").startTime, "09:00");
  const quiet = applyScheduleConstraints(items, { window: "any", noNightlife: true, nightlife: false });
  assert.equal(quiet.find((i) => i.title === "Night bar"), undefined);
  assert.ok(quiet.find((i) => i.title === "Dinner"));
});

test("grounds and a second activity at the same place collapse; a sibling venue does not", () => {
  const here = { latitude: 48.2, longitude: 16.37 };
  const close = { latitude: 48.208, longitude: 16.37 };
  const away = { latitude: 48.22, longitude: 16.37 };
  const grounds = dedupeStops([
    { kind: "activity", category: "attraction", dayIndex: 1, title: "North Palace", ...here },
    { kind: "activity", category: "park", dayIndex: 1, title: "North Palace Gardens", ...close },
  ]);
  assert.deepEqual(grounds.items.map((i) => i.title), ["North Palace"]);
  const reef = dedupeStops([
    { kind: "activity", category: "beach", dayIndex: 2, title: "Coral Reef Beach", ...here },
    { kind: "activity", category: "attraction", dayIndex: 2, title: "Coral Reef Snorkel", ...close },
  ]);
  assert.equal(reef.items.length, 1);
  const apart = dedupeStops([
    { kind: "activity", category: "beach", dayIndex: 2, title: "Coral Reef Beach", ...here },
    { kind: "activity", category: "attraction", dayIndex: 2, title: "Coral Reef Snorkel", ...away },
  ]);
  assert.equal(apart.items.length, 2);
});

test("one-night bases fold unless the ask is a road trip, and a departure-day hotel is dropped", () => {
  const cities = ["Alder", "Alder", "Bram", "Calder", "Denn", "Eld", "Fenn", "Fenn"];
  const merged = mergeShortBases(cities.map((city) => ({ city, anchors: [city] })));
  assert.equal(merged.filter((d) => d.city === "Alder").length, 6);
  assert.equal(merged[2].dayTrip, "Bram");
  assert.equal(merged[6].city, "Fenn");
  const road = mergeShortBases(cities.map((city) => ({ city, anchors: [] })), { keepOneNights: true });
  assert.equal(road[2].city, "Bram");
  assert.equal(road[4].city, "Denn");
  const plans = Array.from({ length: 6 }, () => ({ city: "Bram" }));
  plans[5] = { city: "Calder" };
  const kept = dropStrayHotels(
    [
      { kind: "activity", category: "hotel", dayIndex: 0, title: "Inn Bram" },
      { kind: "activity", category: "hotel", dayIndex: 4, title: "Extra on the way out" },
      { kind: "activity", category: "hotel", dayIndex: 5, title: "Inn Calder" },
    ],
    plans,
    6
  );
  assert.deepEqual(kept.map((i) => i.title), ["Inn Bram", "Inn Calder"]);
});

test("chunk prompts require meals on a middle city change and honor a schedule", async () => {
  const dayPlans = [
    { city: "Bram" }, { city: "Bram" }, { city: "Calder" },
    { city: "Calder" }, { city: "Calder" }, { city: "Calder" },
  ];
  let message;
  const callGemini = async (msg) => {
    message = msg;
    return { ok: true, result: { items: [], arrivals: [{ dayIndex: 2, mode: "bus" }] } };
  };
  const result = await generateDayChunk({
    callGemini,
    userMessage: { mode: "create_trip", text: "x" },
    trip: { destination: "Bram", name: "Bram" },
    dayPlans,
    dayIndexes: [0, 2],
    dayCount: 6,
    stopsGuide: "3 stops",
    pace: "balanced",
    systemInstruction: "sys",
  });
  assert.equal(result.arrivals[0].mode, "bus");
  assert.match(message.days.find((d) => d.dayIndex === 0).requirements, /Lunch is optional/);
  const change = message.days.find((d) => d.dayIndex === 2).requirements;
  assert.match(change, /Exactly one lunch/);
  assert.match(change, /exactly one dinner/i);
  assert.match(change, /Never a second lunch/);
  assert.match(message.outputRequirements, /arrivals/);
  await generateDayChunk({
    callGemini,
    userMessage: { mode: "create_trip", text: "x" },
    trip: { destination: "Bram", name: "Bram" },
    dayPlans: [{ city: "Bram" }, { city: "Bram" }, { city: "Bram" }],
    dayIndexes: [1],
    dayCount: 3,
    stopsGuide: "3 stops",
    pace: "balanced",
    systemInstruction: "sys",
    schedule: { window: "evenings", nightlife: true },
  });
  assert.match(message.days[0].requirements, /No stop before 17:00/);
  assert.match(message.days[0].requirements, /nightlife/i);
  assert.doesNotMatch(message.days[0].requirements, /Exactly one lunch/);
});

test("handler: a continent duration is ideas, a named route is an itinerary, a road trip drives", async () => {
  const ideas = {
    intent: "destination_discovery",
    clarificationNeeded: false,
    clarificationPrompt: "",
    trip: { name: "", destination: "", isDatesSet: false, startDate: null, endDate: null, unscheduledDaysCount: 1, summary: "" },
    items: [stop(0, "other", "North coast", null, null), stop(0, "other", "South coast", null, null)],
  };
  const continentCalls = stubPipeline({ single: ideas });
  const continent = makeRes();
  await handler(
    { method: "POST", headers: {}, body: { mode: "create_trip", text: "a week in Europe" } },
    continent
  );
  assert.notEqual(continent.payload.mode, "clarify");
  assert.equal(continent.payload.routing.deliverable, "destinations");
  assert.equal(continentCalls[0].kind, "single");

  const routeCalls = stubPipeline({ skeleton: SKELETON(10) });
  const route = makeRes();
  await handler(
    { method: "POST", headers: {}, body: { mode: "create_trip", text: "ski bram then calder for 10 days" } },
    route
  );
  assert.notEqual(route.payload.mode, "clarify");
  assert.equal(route.payload.routing.deliverable, "full_itinerary");
  assert.equal(routeCalls[0].kind, "skeleton");

  const roadCalls = stubPipeline({
    skeleton: SKELETON(6, {
      days: [
        { city: "Alder", anchors: ["Market"] },
        { city: "Alder", anchors: ["Museum"] },
        { city: "Alder", anchors: ["Park"] },
        { city: "Bram", anchors: ["Harbor"] },
        { city: "Bram", anchors: ["Fort"] },
        { city: "Bram", anchors: ["Hill"] },
      ],
    }),
  });
  const road = makeRes();
  await handler(
    { method: "POST", headers: {}, body: { mode: "create_trip", text: "Plan a 6 day road trip from Alder to Bram" } },
    road
  );
  assert.equal(road.statusCode, 200);
  assert.equal(road.payload.routing.deliverable, "full_itinerary");
  const drive = road.payload.items.find((i) => /to Bram$/.test(i.title));
  assert.equal(drive.title, "Drive to Bram");
  assert.equal(roadCalls.filter((c) => c.kind === "skeleton").length, 1);

  const letters = stubPipeline({
    single: {
      intent: "full_itinerary",
      clarificationNeeded: false,
      clarificationPrompt: "",
      trip: { name: "甲市", destination: "甲市", isDatesSet: false, startDate: null, endDate: null, unscheduledDaysCount: 5, summary: "x" },
      items: [stop(0, "hotel", "Inn", null, null)],
    },
  });
  const nonLatin = makeRes();
  await handler(
    { method: "POST", headers: {}, body: { mode: "create_trip", text: "5 days in 甲市" } },
    nonLatin
  );
  assert.notEqual(nonLatin.payload.mode, "clarify");
  assert.equal(nonLatin.payload.routing.deliverable, "full_itinerary");
  assert.equal(letters[0].kind, "single");
});

test("day-trip legs get a mode, and hops under 1km or without pins are dropped", () => {
  const walk = planTravelLeg(
    "Inn",
    "Gate",
    { latitude: 41.0, longitude: 12.0 },
    { latitude: 41.012, longitude: 12.0 },
    { purpose: "dayTrip" }
  );
  assert.equal(walk.mode, "walk");
  assert.match(walk.title, /^Walk to /);
  const drive = planTravelLeg(
    "Inn",
    "Ridge",
    { latitude: 41.0, longitude: 12.0 },
    { latitude: 41.4, longitude: 12.0 },
    { purpose: "dayTrip" }
  );
  assert.equal(drive.mode, "drive");
  const hinted = planTravelLeg(
    "Inn",
    "Ridge",
    { latitude: 41.0, longitude: 12.0 },
    { latitude: 41.05, longitude: 12.0 },
    { purpose: "dayTrip", mode: "drive" }
  );
  assert.equal(hinted.mode, "drive");
  const near = addDayTripTravel(
    [
      { kind: "activity", category: "hotel", dayIndex: 1, title: "Inn", latitude: 41.0, longitude: 12.0 },
      { kind: "activity", category: "attraction", dayIndex: 1, title: "Gate", latitude: 41.001, longitude: 12.0 },
    ],
    [{ city: "Alden", dayTrip: "Gate", dayTripBy: "" }]
  );
  assert.equal(near.some((item) => / to /.test(item.title)), false);
});

test("a sit-down meal is a restaurant, and nightlife is only a bar or club", () => {
  const fixed = repairMealCategories([
    { kind: "activity", category: "nightlife", dayIndex: 1, title: "Dinner at the harbor", startTime: "19:30", endTime: "21:00" },
    { kind: "activity", category: "bar", dayIndex: 1, title: "Cellar club", startTime: "22:00", endTime: "23:30" },
    { kind: "activity", category: "nightlife", dayIndex: 2, title: "Osteria", notes: "grilled fish", startTime: "20:00", endTime: "21:30" },
  ]);
  assert.equal(fixed.find((item) => item.title.startsWith("Dinner")).category, "restaurant");
  assert.equal(fixed.find((item) => item.title === "Cellar club").category, "bar");
  assert.equal(fixed.find((item) => item.title === "Osteria").category, "restaurant");
});

test("busy days, quiet trips, and a nightlife ask are read from the wording", () => {
  const busy = inferScheduleConstraints("conference all day, only free in the evenings, 4 days in bram");
  assert.equal(busy.window, "evenings");
  assert.equal(busy.allowLunch, false);
  const quiet = inferScheduleConstraints("a quiet week in bram, no nightlife");
  assert.equal(quiet.noNightlife, true);
  assert.equal(quiet.nightlife, false);
  const night = inferScheduleConstraints("a long weekend in bram for nightlife");
  assert.equal(night.nightlife, true);
  assert.equal(night.noNightlife, false);
  const hours = inferScheduleConstraints("keep it to business hours in bram");
  assert.equal(hours.window, "daytime");
});

test("moveable feasts use a formula, and an unsure guess is not trusted", () => {
  const easter2026 = new Date(easterSundayMs(2026));
  assert.equal(easter2026.getUTCDay(), 0);
  assert.equal(easter2026.toISOString().slice(0, 10), "2026-04-05");
  const next = resolveComputableHoliday("easter week in bram", 7, TODAY);
  assert.equal(next.holiday, "Easter");
  assert.equal(next.startDate > "2026-12-10", true);
  const intent = extractTripIntent("easter week in bram", TODAY);
  assert.equal(intent.holiday, "Easter");
  assert.equal(intent.holidayPhrase, null);
  assert.ok(intent.startDate);
  const july = extractTripIntent("a week in bram around July 4th", TODAY);
  assert.equal(july.holiday, "July 4");
  assert.match(july.startDate, /^2027-07-/);
  assert.equal(july.holidayPhrase, null);
  const diwali = extractTripIntent("10 days in bram during diwali", TODAY);
  assert.equal(diwali.holiday, "diwali");
  assert.equal(diwali.holidayPhrase, "diwali");
  assert.equal(diwali.startDate, null);
  assert.equal(trustHolidayGuess({ confidence: "low", start: "2027-10-20", end: "2027-10-29" }), false);
  assert.equal(trustHolidayGuess({ confidence: "high", start: "2027-10-20", end: "2027-10-29" }), true);
  assert.equal(trustHolidayGuess({ confidence: "high", start: null, end: null }), false);
  const spring = extractTripIntent("a week in bram over spring break", TODAY);
  const questions = buildClarification({ intent: { ...spring, holidayUnsure: true }, destination: "bram", text: "a week in bram over spring break" });
  assert.equal(questions.some((q) => q.id === "holiday"), true);
});

test("discovery wording stays ideas, and gibberish or a placeholder destination clarifies", async () => {
  assert.equal(isPlaceDiscoveryAsk("best places for a beach week in June"), true);
  assert.equal(isPlaceDiscoveryAsk("plan a 5 day trip to Lisbon, best food"), false);
  assert.equal(isGibberishToken("asdf"), true);
  assert.equal(isGibberishToken("bram"), false);
  assert.equal(textNamesAPlace("5 days asdf qwerty"), false);
  assert.equal(isUnparseableAsk("asdf qwerty zxcv"), true);
  assert.equal(isUnparseableAsk("???"), true);
  assert.equal(isUnparseableAsk("plan a week in bram"), false);
  assert.equal(isPlaceholderDestination("Undetermined"), true);
  assert.equal(isPlaceholderDestination("Bram"), false);

  const ideas = {
    intent: "destination_discovery",
    clarificationNeeded: false,
    clarificationPrompt: "",
    trip: { name: "", destination: "", isDatesSet: false, startDate: null, endDate: null, unscheduledDaysCount: 1, summary: "" },
    items: [stop(0, "other", "North shore", null, null), stop(0, "other", "South shore", null, null)],
  };
  stubPipeline({ single: ideas });
  const discovered = makeRes();
  await handler(
    { method: "POST", headers: {}, body: { mode: "create_trip", text: "best places for a food tour in October" } },
    discovered
  );
  assert.equal(discovered.payload.routing.deliverable, "destinations");
  assert.equal(discovered.payload.routing.isRecommendation, true);
  assert.notEqual(discovered.payload.mode, "clarify");

  const junk = makeRes();
  await handler(
    { method: "POST", headers: {}, body: { mode: "create_trip", requireItinerary: true, text: "asdf qwerty zxcv" } },
    junk
  );
  assert.equal(junk.payload.mode, "clarify");
  assert.ok(junk.payload.questions.some((q) => q.id === "destination"));

  stubPipeline({
    single: {
      intent: "full_itinerary",
      clarificationNeeded: false,
      clarificationPrompt: "",
      trip: { name: "Undetermined", destination: "Undetermined", isDatesSet: false, startDate: null, endDate: null, unscheduledDaysCount: 3, summary: "x" },
      items: [stop(0, "hotel", "Stay in Undetermined", null, null), stop(0, "cafe", "Cafe", "09:00", "10:00")],
    },
  });
  const placeholder = makeRes();
  await handler(
    { method: "POST", headers: {}, body: { mode: "create_trip", requireItinerary: true, text: "plan a long weekend in bram" } },
    placeholder
  );
  assert.equal(placeholder.payload.mode, "clarify");
  assert.equal(placeholder.payload.items, undefined);
});

test("mid-trip one-night hotels fold unless the ask is a road trip", () => {
  const hotels = [
    { kind: "activity", category: "hotel", dayIndex: 0, title: "Inn Alder", location: "Alder" },
    { kind: "activity", category: "hotel", dayIndex: 3, title: "Inn Bram", location: "Bram" },
    { kind: "activity", category: "hotel", dayIndex: 4, title: "Inn Calder", location: "Calder" },
    { kind: "activity", category: "hotel", dayIndex: 6, title: "Inn Denn", location: "Denn" },
  ];
  const folded = dropOneNightHotels(hotels, 8, { keepOneNights: false });
  assert.deepEqual(folded.map((item) => item.title), ["Inn Alder", "Inn Calder", "Inn Denn"]);
  const road = dropOneNightHotels(hotels, 8, { keepOneNights: true });
  assert.equal(road.length, 4);
  const cities = ["Alder", "Alder", "Bram", "Calder", "Denn", "Denn", "Denn"];
  const merged = mergeShortBases(cities.map((city) => ({ city, anchors: [] })));
  assert.equal(merged.filter((day) => day.city === "Bram").length, 0);
  assert.equal(merged.filter((day) => day.city === "Calder").length, 0);
});

test("a clarify question never treats a prompt fragment as a holiday, and fuzzy lengths parse", () => {
  assert.equal(inferDays("10 dys in bram").days, 10);
  assert.equal(inferDays("a week and a half in bram").days, 10);
  assert.equal(inferDays("a week and half in bram").days, 10);
  const prompts = [
    "a week and a half in bram",
    "10 dys in bram",
    "4 days in bram for snorkeling",
    "meetings all day in bram for 5 days",
    "plan 6 days in bram, half the time outdoors",
    "a food tour in bram for 4 days",
  ];
  for (const text of prompts) {
    const intent = extractTripIntent(text, TODAY);
    assert.equal(intent.holidayPhrase, null, text);
    assert.ok(intent.days >= 2, text);
    assert.equal(intent.startDate, null, text);
    const questions = buildClarification({ intent, destination: inferDestination(text) || "bram", text });
    assert.equal(questions.some((q) => q.id === "holiday"), false, text);
    for (const q of questions) {
      assert.doesNotMatch(q.prompt, /what dates should i use for/i, text);
      for (const token of text.toLowerCase().split(/\W+/).filter((word) => word.length >= 4)) {
        if (/\b(?:bram|days|week|half|tour|food|plan|time)\b/.test(token)) continue;
        assert.equal(q.prompt.toLowerCase().includes(token), false, `${text} -> ${q.prompt}`);
      }
    }
  }
  const span = extractTripIntent("from the 28th of march until april 2 in bram", TODAY);
  assert.equal(span.startDate, "2027-03-28");
  assert.equal(span.endDate, "2027-04-02");
  assert.equal(span.days, 6);
  const answered = extractTripIntent("10 days in bram for the holidays", TODAY, null, { holiday: "christmas" });
  assert.equal(answered.days, 10);
  const start = Date.parse(`${answered.startDate}T00:00:00.000Z`);
  const end = Date.parse(`${answered.endDate}T00:00:00.000Z`);
  assert.equal(Math.round((end - start) / 86400000) + 1, 10);
});

test("day-trip mode comes from the model, and errands or far sights are not drives", () => {
  const boat = planTravelLeg(
    "Quay",
    "Atoll",
    { latitude: 4.0, longitude: 73.0 },
    { latitude: 4.3, longitude: 73.2 },
    { purpose: "dayTrip", mode: "boat" }
  );
  assert.equal(boat.mode, "ferry");
  const tooFar = planTravelLeg(
    "Base",
    "Ridge",
    { latitude: 41.0, longitude: 12.0 },
    { latitude: 43.2, longitude: 12.0 },
    { purpose: "dayTrip", mode: "drive" }
  );
  assert.equal(tooFar, null);
  const coffee = addDayTripTravel(
    [
      { kind: "activity", category: "hotel", dayIndex: 0, title: "Inn", location: "Bram", latitude: 41.0, longitude: 12.0 },
      { kind: "activity", category: "cafe", dayIndex: 0, title: "Morning coffee", location: "Bram", latitude: 41.25, longitude: 12.0 },
    ],
    [{ city: "Bram", dayTrip: "coffee", dayTripBy: "drive" }]
  );
  assert.equal(coffee.some((item) => / to /.test(item.title)), false);
});

test("hotels survive folding, titles match the address, and every listed place is a base", () => {
  const plans = Array.from({ length: 6 }, () => ({ city: "Bram" }));
  const kept = dropStrayHotels(
    [
      { kind: "activity", category: "hotel", dayIndex: 0, title: "Stay in Bram", location: "Bram" },
      { kind: "activity", category: "hotel", dayIndex: 2, title: "Grand Hotel", location: "1 Road, Bram" },
    ],
    plans,
    6
  );
  assert.ok(kept.some((item) => item.title === "Grand Hotel" && item.dayIndex === 0));
  const covered = ensureHotelCoverage(
    [{ kind: "activity", category: "hotel", dayIndex: 3, title: "Grand Hotel", location: "1 Road, Bram" }],
    6
  );
  assert.equal(covered.find((item) => item.category === "hotel").dayIndex, 0);
  const aligned = alignHotelTitles(
    [{ kind: "activity", category: "hotel", dayIndex: 0, title: "Grand Calder Hotel", location: "1 Road, Bram" }],
    [{ city: "Bram" }, { city: "Calder" }]
  );
  assert.equal(aligned[0].title, "Grand Hotel");
  const route = requestedRoutePlaces("3 weeks through bram, calder, and denn");
  assert.deepEqual(route.map((place) => place.toLowerCase()), ["bram", "calder", "denn"]);
  const placed = ensureRequestedPlaces(
    Array.from({ length: 12 }, () => ({ city: "Bram", anchors: [] })),
    route
  );
  assert.ok(placed.filter((day) => day.city.toLowerCase() === "calder").length >= 2);
  assert.ok(placed.filter((day) => day.city.toLowerCase() === "denn").length >= 2);
  const off = dropOffBaseStops(
    [
      { kind: "activity", category: "hotel", dayIndex: 0, title: "Inn", latitude: 41, longitude: 12 },
      { kind: "activity", category: "museum", dayIndex: 3, title: "Far museum", location: "Denn", latitude: 48, longitude: 12 },
    ],
    [{ city: "Bram" }, { city: "Bram" }, { city: "Bram" }, { city: "Bram" }]
  );
  assert.equal(off.some((item) => item.title === "Far museum"), false);
  const legs = ensureBaseLegs(
    [{ kind: "activity", category: "hotel", dayIndex: 0, title: "Inn Bram" }],
    [{ city: "Bram" }, { city: "Bram" }, { city: "Calder", arriveBy: "train" }]
  );
  assert.ok(legs.some((item) => item.title === "Train to Calder"));
  assert.equal(asksForIslandHop("island hop for a week"), true);
  assert.equal(asksForIslandHop("a week in bram"), false);
});

test("leg destinations are skeleton cities, never a prompt fragment or a bare country", () => {
  const ask = "a week of snorkeling the reef across japan";
  const plans = [
    { city: "Bram", anchors: [] },
    { city: "Bram", anchors: [] },
    { city: "Japan", anchors: [], dayTrip: "Granada" },
  ];
  const repaired = repairLegDestinations(
    [
      { kind: "activity", category: "other", dayIndex: 0, title: "Train to snorkeling the reef", location: "Bram to snorkeling the reef" },
      { kind: "flight", dayIndex: 2, title: "Flight to Japan", flightToCode: "Japan", flightFromCode: "Bram" },
      { kind: "activity", category: "hotel", dayIndex: 2, title: "Inn", location: "1 Road, Tokyo, Japan", latitude: 35.68, longitude: 139.69 },
      { kind: "activity", category: "other", dayIndex: 2, title: "Drive to Granada", location: "Tokyo to Granada" },
      { kind: "activity", category: "other", dayIndex: 1, title: "Train to Calder", location: "Bram to Calder" },
    ],
    [{ city: "Bram" }, { city: "Calder", arriveBy: "train" }, plans[2]],
    ask
  );
  assert.equal(repaired.find((item) => item.dayIndex === 0).title, "Train to Bram");
  assert.equal(repaired.find((item) => item.kind === "flight").title, "Flight to Tokyo");
  assert.equal(repaired.find((item) => item.kind === "flight").flightToCode, "Tokyo");
  assert.equal(repaired.find((item) => item.dayIndex === 2 && item.kind !== "flight" && item.category !== "hotel").title, "Drive to Granada");
  assert.equal(repaired.find((item) => item.dayIndex === 1).title, "Train to Calder");
  for (const item of repaired.filter((entry) => / to /.test(entry.title))) {
    assert.equal(/snorkeling|reef|japan/i.test(item.title), false);
  }
});

test("a stop more than 50 km away keeps an outbound and a return", () => {
  const hotel = { kind: "activity", category: "hotel", dayIndex: 1, title: "Inn", location: "Bram", latitude: 41.0, longitude: 12.0 };
  const sight = { kind: "activity", category: "attraction", dayIndex: 1, title: "Hill fort", location: "Hill fort, Bram", latitude: 41.58, longitude: 12.0, startTime: "11:00", endTime: "13:00" };
  const legs = addDayTripTravel([hotel, sight], [{ city: "Bram" }, { city: "Bram" }]);
  const travel = legs.filter((item) => /^(?:Train|Bus|Drive|Flight|Ferry|Travel|Walk|Transit) to /.test(item.title));
  assert.equal(travel.length, 2);
  assert.equal(travel[0].dayIndex, 1);
  assert.equal(travel[1].dayIndex, 1);
});

test("explicit city lists keep a base per city, and a far drop uses that day's base", () => {
  assert.equal(inferDays("1 day in Bram, 1 day in Calder, 1 day in Denn").days, 3);
  assert.equal(inferDays("bram, calder 1 wk").days, 7);
  const perDay = explicitCityStays("1 day in Bram, 1 day in Calder, 1 day in Denn");
  assert.equal(perDay.perDay, true);
  const assigned = applyExplicitCityStays(
    Array.from({ length: 3 }, () => ({ city: "Bram", anchors: ["Old sight"] })),
    perDay
  );
  assert.deepEqual(assigned.map((day) => day.city), ["Bram", "Calder", "Denn"]);
  const week = explicitCityStays("Bram, Calder 1 wk");
  assert.equal(week.perDay, false);
  const split = applyExplicitCityStays(
    Array.from({ length: 7 }, () => ({ city: "Bram", anchors: [] })),
    week
  );
  assert.ok(split.filter((day) => day.city === "Bram").length >= 2);
  assert.ok(split.filter((day) => day.city === "Calder").length >= 2);
  assert.equal(maxBases(21, "balanced") <= Math.floor(21 / 4) + 1, true);
  assert.equal(maxBases(21, "packed") <= Math.floor(21 / 4) + 1, true);
  const kept = dropOffBaseStops(
    [
      { kind: "activity", category: "hotel", dayIndex: 0, title: "Inn Bram", location: "Bram", latitude: 41, longitude: 12 },
      { kind: "activity", category: "museum", dayIndex: 2, title: "Calder museum", location: "Calder", latitude: 48, longitude: 12 },
    ],
    [{ city: "Bram" }, { city: "Bram" }, { city: "Calder" }, { city: "Calder" }]
  );
  assert.equal(kept.some((item) => item.title === "Calder museum"), true);
});

test("high-confidence holiday dates keep the year, and a stated length still sets the span", () => {
  const trip = { isDatesSet: false, startDate: null, endDate: null, unscheduledDaysCount: 7 };
  const intent = extractTripIntent("a week in bram over spring break", TODAY);
  assert.equal(intent.holidayPhrase, "spring break");
  assert.equal(intent.startDate, null);
  const applied = applyTrustedHolidayDates(trip, intent, { confidence: "high", start: "2027-03-15", end: "2027-03-26" });
  assert.equal(applied, true);
  assert.equal(trip.isDatesSet, true);
  assert.equal(trip.startDate, "2027-03-15");
  assert.equal(trip.endDate, "2027-03-21");
  const diwali = { isDatesSet: false, startDate: null, endDate: null, unscheduledDaysCount: 10 };
  const diwaliIntent = extractTripIntent("10 days in bram during diwali", TODAY);
  assert.equal(applyTrustedHolidayDates(diwali, diwaliIntent, { confidence: "low", start: "2027-10-20", end: "2027-10-29" }), false);
  assert.equal(diwali.startDate, null);
  assert.equal(applyTrustedHolidayDates(diwali, diwaliIntent, { confidence: "high", start: "2027-10-20", end: "2027-10-29" }), true);
  assert.equal(diwali.startDate, "2027-10-20");
  assert.equal(diwali.endDate, "2027-10-29");
});

test("old clients get the legacy clarify body, and new clients keep questions", async () => {
  const oldRes = makeRes();
  await handler(
    { method: "POST", headers: {}, body: { mode: "create_trip", text: "I want a 10 day trip for the holidays" } },
    oldRes
  );
  assert.equal(oldRes.statusCode, 200);
  assert.equal(oldRes.payload.mode, undefined);
  assert.equal(oldRes.payload.intent, "clarification_needed");
  assert.equal(oldRes.payload.clarificationNeeded, true);
  assert.equal(oldRes.payload.items.length, 0);
  assert.equal(oldRes.payload.trip, null);
  assert.deepEqual(oldRes.payload.alternatives, []);
  assert.equal(typeof oldRes.payload.clarificationPrompt, "string");
  assert.ok(oldRes.payload.clarificationPrompt.length > 0);
  assert.equal(oldRes.payload.questions, undefined);

  const newer = makeRes();
  await handler(
    { method: "POST", headers: {}, body: { mode: "create_trip", requireItinerary: false, text: "I want a 10 day trip for the holidays" } },
    newer
  );
  assert.equal(newer.payload.mode, "clarify");
  assert.ok(newer.payload.questions.some((q) => q.id === "holiday"));
  assert.equal(newer.payload.clarificationNeeded, undefined);
});
