// Per-mode Gemini thinking level.
// Run: node --test test/
import test from "node:test";
import assert from "node:assert/strict";

process.env.GEMINI_API_KEY = "test-key";

const mod = await import("../api/ai.js");
const handler = mod.default;
const { resolveThinkingLevel } = mod.__testables;

const CHICAGO = { latitude: 41.8781, longitude: -87.6298, label: "Chicago, IL" };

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

/** Stubs fetch with an empty-but-valid model answer and records request bodies. */
function stubGemini() {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), body: JSON.parse(options.body) });
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      intent: "day_plan",
                      clarificationNeeded: false,
                      clarificationPrompt: "",
                      items: [],
                    }),
                  },
                ],
              },
            },
          ],
        }),
    };
  };
  return calls;
}

async function run(body) {
  const calls = stubGemini();
  await handler({ method: "POST", body }, makeRes());
  return calls;
}

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  return Promise.resolve(fn()).finally(() => {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}

test("code defaults: every mode low (create_trip was medium until Dec 2026)", () => {
  assert.equal(resolveThinkingLevel("plan_day", "gemini-3.6-flash", {}), "low");
  assert.equal(resolveThinkingLevel("place_finder", "gemini-3.6-flash", {}), "low");
  assert.equal(resolveThinkingLevel("recommendations", "gemini-3.6-flash", {}), "low");
  assert.equal(resolveThinkingLevel("create_trip", "gemini-3.6-flash", {}), "low");
});

test("unknown modes send nothing", () => {
  assert.equal(resolveThinkingLevel("clarification", "gemini-3.6-flash", {}), null);
});

test("GEMINI_THINKING_LEVELS_JSON overrides one mode and leaves the rest", () => {
  const env = { GEMINI_THINKING_LEVELS_JSON: '{"plan_day":"High","create_trip":"default"}' };
  assert.equal(resolveThinkingLevel("plan_day", "gemini-3.6-flash", env), "high");
  assert.equal(resolveThinkingLevel("create_trip", "gemini-3.6-flash", env), null);
  assert.equal(resolveThinkingLevel("place_finder", "gemini-3.6-flash", env), "low");
});

test("malformed or invalid overrides fall back safely", () => {
  assert.equal(
    resolveThinkingLevel("plan_day", "gemini-3.6-flash", { GEMINI_THINKING_LEVELS_JSON: "{nope" }),
    "low"
  );
  assert.equal(
    resolveThinkingLevel("plan_day", "gemini-3.6-flash", {
      GEMINI_THINKING_LEVELS_JSON: '{"plan_day":"turbo"}',
    }),
    null
  );
});

test("models without thinkingLevel support (e.g. 2.5) never get it", () => {
  assert.equal(resolveThinkingLevel("plan_day", "gemini-2.5-flash", {}), null);
});

test("handler sends generationConfig.thinkingConfig.thinkingLevel per mode", async () => {
  await withEnv({ GEMINI_MODEL: undefined, GEMINI_THINKING_LEVELS_JSON: undefined }, async () => {
    const day = await run({
      mode: "plan_day",
      text: "Plan my Tuesday in Lisbon: breakfast, two museums, lunch, dinner",
      userLocation: CHICAGO,
    });
    assert.equal(day[0].body.generationConfig.thinkingConfig.thinkingLevel, "low");

    const finder = await run({
      mode: "place_finder",
      text: "best pastel de nata places in Lisbon",
      userLocation: { latitude: 38.7223, longitude: -9.1393, label: "Lisbon" },
    });
    assert.equal(finder[0].body.generationConfig.thinkingConfig.thinkingLevel, "low");

    const trip = await run({
      mode: "create_trip",
      text: "Plan a 5 day trip to Lisbon",
    });
    assert.ok(trip.length >= 1);
    for (const c of trip) {
      assert.equal(c.body.generationConfig.thinkingConfig.thinkingLevel, "low");
    }
  });
});

test("handler honors the env override and omits thinkingConfig on 'default'", async () => {
  await withEnv(
    { GEMINI_MODEL: undefined, GEMINI_THINKING_LEVELS_JSON: '{"plan_day":"default"}' },
    async () => {
      const day = await run({
        mode: "plan_day",
        text: "Plan my Tuesday in Lisbon: breakfast, two museums, lunch, dinner",
        userLocation: CHICAGO,
      });
      assert.equal("thinkingConfig" in day[0].body.generationConfig, false);
    }
  );
});

test("a GEMINI_MODEL override to a pre-3 model omits thinkingConfig", async () => {
  await withEnv({ GEMINI_MODEL: "gemini-2.5-flash", GEMINI_THINKING_LEVELS_JSON: undefined }, async () => {
    const day = await run({
      mode: "plan_day",
      text: "Plan my Tuesday in Lisbon: breakfast, two museums, lunch, dinner",
      userLocation: CHICAGO,
    });
    assert.ok(day[0].url.includes("gemini-2.5-flash"));
    assert.equal("thinkingConfig" in day[0].body.generationConfig, false);
  });
});
