import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assessGpsTrackQuality,
  concatPaths,
  downsamplePathUniform,
  gpsFarFromDayStops,
  GPS_FAR_FROM_DAY_STOPS_KM,
  MAX_INTERMEDIATES_PER_LEG,
  minTrackDistanceToStopsKm,
  splitRouteLegs,
  sumLegMetrics,
} from "../route-routing.util";
import { pathFromWaypoints } from "../polyline.util";

describe("splitRouteLegs", () => {
  const pt = (i: number) => ({ lat: 50 + i * 0.01, lng: 30 + i * 0.01 });

  it("returns single leg when intermediates fit limit", () => {
    const intermediates = Array.from({ length: 10 }, (_, i) => pt(i + 1));
    const legs = splitRouteLegs(pt(0), intermediates, pt(11));
    assert.equal(legs.length, 1);
    assert.equal(legs[0]!.intermediates.length, 10);
  });

  it("splits 95 intermediates into two legs with overlap", () => {
    const intermediates = Array.from({ length: 95 }, (_, i) => pt(i + 1));
    const legs = splitRouteLegs(pt(0), intermediates, pt(96));
    assert.ok(legs.length >= 2);
    for (const leg of legs) {
      assert.ok(leg.intermediates.length <= MAX_INTERMEDIATES_PER_LEG);
    }
  });

  it("splits 100 waypoints into multiple legs with overlap", () => {
    const intermediates = Array.from({ length: 100 }, (_, i) => pt(i + 1));
    const legs = splitRouteLegs(pt(0), intermediates, pt(101));
    assert.ok(legs.length >= 2);
    for (const leg of legs) {
      assert.ok(leg.intermediates.length <= MAX_INTERMEDIATES_PER_LEG);
    }
    assert.equal(legs[0]!.destination.lat, legs[1]!.origin.lat);
    assert.equal(legs[0]!.destination.lng, legs[1]!.origin.lng);
    const lastLeg = legs[legs.length - 1]!;
    assert.equal(lastLeg.destination.lat, pt(101).lat);
  });
});

describe("concatPaths", () => {
  it("merges without duplicate stitch point", () => {
    const a = [
      { lat: 1, lng: 1 },
      { lat: 2, lng: 2 },
    ];
    const b = [
      { lat: 2, lng: 2 },
      { lat: 3, lng: 3 },
    ];
    const merged = concatPaths([a, b]);
    assert.equal(merged.length, 3);
    assert.deepEqual(merged[1], { lat: 2, lng: 2 });
  });
});

describe("sumLegMetrics", () => {
  it("sums distance and duration", () => {
    const r = sumLegMetrics([
      { distanceKm: 10.2, durationMin: 15 },
      { distanceKm: 5.3, durationMin: 8 },
    ]);
    assert.equal(r.distanceKm, 15.5);
    assert.equal(r.durationMin, 23);
  });
});

describe("downsamplePathUniform", () => {
  it("keeps endpoints", () => {
    const path = Array.from({ length: 200 }, (_, i) => ({ lat: i, lng: i }));
    const out = downsamplePathUniform(path, 100);
    assert.equal(out[0]!.lat, 0);
    assert.equal(out[out.length - 1]!.lat, 199);
    assert.ok(out.length <= 100);
  });
});

describe("multi-leg path vs straight fallback", () => {
  it("concatenated leg paths have more points than waypoint chain", () => {
    const origin = { lat: 50.45, lng: 30.52 };
    const destination = { lat: 50.46, lng: 30.54 };
    const intermediates = Array.from({ length: 5 }, (_, i) => ({
      lat: 50.45 + i * 0.002,
      lng: 30.52 + i * 0.002,
    }));
    const straight = pathFromWaypoints(origin, intermediates, destination);
    const simulatedLegPaths = [
      [
        origin,
        { lat: 50.451, lng: 30.521 },
        { lat: 50.452, lng: 30.522 },
        intermediates[0]!,
      ],
      [
        intermediates[0]!,
        { lat: 50.453, lng: 30.523 },
        intermediates[2]!,
        destination,
      ],
    ];
    const road = concatPaths(simulatedLegPaths);
    assert.ok(road.length > straight.length);
  });
});

describe("assessGpsTrackQuality", () => {
  it("marks dense track with low coverage as partial, not degraded", () => {
    const q = assessGpsTrackQuality(386, 0.12);
    assert.equal(q.degraded, false);
    assert.equal(q.partialCoverage, true);
    assert.equal(q.degradedReason, "gps_partial_coverage");
  });

  it("marks sparse low-coverage track as degraded", () => {
    const q = assessGpsTrackQuality(30, 0.12);
    assert.equal(q.degraded, true);
    assert.equal(q.degradedReason, "low_gps_coverage");
  });

  it("uses 0.7 coverage threshold (aligns with payout policy)", () => {
    const mid = assessGpsTrackQuality(200, 0.52);
    assert.equal(mid.lowCoverage, true);
    assert.equal(mid.partialCoverage, true);
    assert.equal(mid.degradedReason, "gps_partial_coverage");

    const ok = assessGpsTrackQuality(200, 0.75);
    assert.equal(ok.lowCoverage, false);
    assert.equal(ok.partialCoverage, false);
    assert.equal(ok.degradedReason, null);
  });
});

describe("gpsFarFromDayStops", () => {
  const odesaVisit = { lat: 46.48, lng: 30.73 };
  const odesaTrack = [
    { lat: 46.482, lng: 30.732 },
    { lat: 46.47, lng: 30.74 },
  ];
  const lvivTrack = [
    { lat: 49.84, lng: 24.03 },
    { lat: 49.85, lng: 24.02 },
  ];

  it("null / false when there are no stops or no samples", () => {
    assert.equal(minTrackDistanceToStopsKm(odesaTrack, []), null);
    assert.equal(gpsFarFromDayStops(odesaTrack, []), false);
    assert.equal(gpsFarFromDayStops([], [odesaVisit]), false);
  });

  it("false when the track approaches the visit", () => {
    const minKm = minTrackDistanceToStopsKm(odesaTrack, [odesaVisit]);
    assert.ok(minKm != null && minKm < 1);
    assert.equal(gpsFarFromDayStops(odesaTrack, [odesaVisit]), false);
  });

  it("true when the track stays in Lviv while the stop is in Odesa", () => {
    const minKm = minTrackDistanceToStopsKm(lvivTrack, [odesaVisit]);
    assert.ok(minKm != null && minKm > GPS_FAR_FROM_DAY_STOPS_KM);
    assert.equal(gpsFarFromDayStops(lvivTrack, [odesaVisit]), true);
  });
});
