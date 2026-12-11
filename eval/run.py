#!/usr/bin/env python3
"""Intent/latency eval for POST /api/ai create_trip. No secrets needed.

usage: python3 eval/run.py [endpoint] [out.json]
       cd eval && python3 run.py [endpoint] [out.json]

Default endpoint is the public prod proxy. Default output is results.json in the
current directory. prompts.json is loaded next to this file.

Each prompt has an "expect":
  itinerary — day-by-day plan, day coverage and date span match "days"
  ideas     — destination ideas (routing.deliverable destinations), not an itinerary
  clarify   — { mode: "clarify", questions, partialIntent } and no guessed trip
"""
import json, re, sys, time, datetime as dt, urllib.request, concurrent.futures as cf
from pathlib import Path

URL = sys.argv[1] if len(sys.argv) > 1 else "https://trip-planner-ai-proxy.vercel.app/api/ai"
OUT = sys.argv[2] if len(sys.argv) > 2 else "results.json"
PROMPTS = Path(__file__).resolve().parent / "prompts.json"
P = json.loads(PROMPTS.read_text())

def outcome(d):
    if d.get("mode") == "clarify":
        qs = d.get("questions") if isinstance(d.get("questions"), list) else []
        shape = (
            1 <= len(qs) <= 2
            and isinstance(d.get("partialIntent"), dict)
            and all(
                isinstance(q, dict)
                and q.get("id")
                and q.get("prompt")
                and isinstance(q.get("options"), list)
                and len(q.get("options")) >= 1
                and isinstance(q.get("allowsCustom"), bool)
                for q in qs
            )
        )
        return "clarify" if shape else "clarify-bad"
    routing = d.get("routing") or {}
    items = d.get("items") or []
    if routing.get("isRecommendation"):
        if routing.get("deliverable") == "destinations" and not any(
            isinstance(i, dict) and i.get("kind") == "activity" for i in items
        ):
            return "ideas"
        return "list"
    return "itinerary"

def go(p):
    body = json.dumps({
        "mode": "create_trip",
        "requireItinerary": True,
        "text": p["text"],
        "rawText": p["text"],
    }).encode()
    t = time.time()
    try:
        r = urllib.request.urlopen(
            urllib.request.Request(URL, body, {"Content-Type": "application/json"}),
            timeout=130,
        )
        d = json.loads(r.read())
    except Exception as e:
        return {"id": p["id"], "expect": p.get("expect", "itinerary"), "want": p["days"], "err": str(e), "secs": round(time.time() - t, 1)}
    kind = outcome(d)
    it = d.get("items") or []
    tr = d.get("trip") or {}
    travel = re.compile(r"^(?:train|bus|drive|flight|ferry|travel)\s+to\b", re.I)
    stops = [
        i for i in it
        if isinstance(i, dict)
        and i.get("kind") == "activity"
        and i.get("category") not in ("hotel", "transport")
        and not travel.match(str(i.get("title") or ""))
    ]
    per = {}
    for i in stops:
        per[i.get("dayIndex")] = per.get(i.get("dayIndex"), 0) + 1
    span = None
    if tr.get("isDatesSet") and tr.get("startDate") and tr.get("endDate"):
        span = (dt.date.fromisoformat(tr["endDate"]) - dt.date.fromisoformat(tr["startDate"])).days + 1
    want = p["days"]
    expect = p.get("expect", "itinerary")
    return {
        "id": p["id"],
        "text": p["text"],
        "expect": expect,
        "outcome": kind,
        "want": want,
        "secs": round(time.time() - t, 1),
        "itinerary": kind == "itinerary",
        "dayCoverage": len([k for k in per if k is not None and 0 <= k < want]),
        "dateSpan": span,
        "minStops": min(per.values()) if per else 0,
        "maxStops": max(per.values()) if per else 0,
        "hasHotel": any(isinstance(i, dict) and i.get("category") == "hotel" for i in it),
        "placeholderStays": sum(
            1 for i in it
            if isinstance(i, dict) and i.get("category") == "hotel" and re.match(r"(?i)^stay in\b", str(i.get("title") or ""))
        ),
        "nItems": len(it),
        "datesSet": tr.get("isDatesSet"),
        "start": tr.get("startDate"),
        "end": tr.get("endDate"),
        "tripIntent": d.get("tripIntent"),
        "questions": [q.get("id") for q in (d.get("questions") or [])] if kind.startswith("clarify") else None,
        "deliverable": (d.get("routing") or {}).get("deliverable"),
    }

def failing(r):
    if r.get("err"):
        return True
    expect = r.get("expect", "itinerary")
    if r.get("outcome") != expect:
        return True
    if expect == "itinerary" and (
        r["dayCoverage"] != r["want"] or r["dateSpan"] not in (None, r["want"])
    ):
        return True
    return False

with cf.ThreadPoolExecutor(6) as ex:
    res = list(ex.map(go, P))
Path(OUT).write_text(json.dumps(res, indent=1) + "\n")
bad = [r for r in res if failing(r)]
for r in res:
    if r.get("err"):
        print(r["id"], r["err"])
    elif r.get("expect") == "itinerary":
        print(
            r["id"], r["secs"], "days", r["dayCoverage"], "/", r["want"],
            "span", r["dateSpan"], "stops", r["minStops"], "-", r["maxStops"],
            "itin" if r["outcome"] == "itinerary" else r["outcome"],
        )
    else:
        print(r["id"], r.get("outcome"), r.get("questions") or r.get("deliverable"), r.get("secs"))
print("FAILING:", [r["id"] for r in bad])
