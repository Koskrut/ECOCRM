import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildOsrmCoordinatePath,
  buildOsrmTraceCoordinatePath,
  parseOsrmMatchResponse,
  parseOsrmNearestResponse,
  parseOsrmRouteResponse,
  routeWaypointsCacheKey,
} from "../osrm-response.util";

describe("buildOsrmCoordinatePath", () => {
  it("formats lon,lat chain with intermediates", () => {
    const s = buildOsrmCoordinatePath(
      { lat: 50.45, lng: 30.52 },
      [{ lat: 50.46, lng: 30.53 }],
      { lat: 50.47, lng: 30.54 },
    );
    assert.equal(s, "30.52,50.45;30.53,50.46;30.54,50.47");
  });
});

describe("buildOsrmTraceCoordinatePath", () => {
  it("formats GPS trace coordinates", () => {
    const s = buildOsrmTraceCoordinatePath([
      { lat: 50.45, lng: 30.52 },
      { lat: 50.46, lng: 30.53 },
    ]);
    assert.equal(s, "30.52,50.45;30.53,50.46");
  });
});

describe("parseOsrmRouteResponse", () => {
  it("parses Ok response with geojson geometry", () => {
    const parsed = parseOsrmRouteResponse({
      code: "Ok",
      routes: [
        {
          distance: 5200,
          duration: 720,
          geometry: {
            type: "LineString",
            coordinates: [
              [30.52, 50.45],
              [30.53, 50.46],
            ],
          },
        },
      ],
    });
    assert.ok(parsed);
    assert.equal(parsed!.distanceKm, 5.2);
    assert.equal(parsed!.durationMin, 12);
    assert.equal(parsed!.path.length, 2);
    assert.deepEqual(parsed!.path[0], { lat: 50.45, lng: 30.52 });
  });

  it("returns null for non-Ok code", () => {
    assert.equal(parseOsrmRouteResponse({ code: "NoRoute" }), null);
  });
});

describe("parseOsrmMatchResponse", () => {
  it("parses Ok matchings with geojson geometry", () => {
    const parsed = parseOsrmMatchResponse({
      code: "Ok",
      matchings: [
        {
          distance: 3100,
          duration: 480,
          confidence: 0.9,
          geometry: {
            type: "LineString",
            coordinates: [
              [30.52, 50.45],
              [30.525, 50.455],
              [30.53, 50.46],
            ],
          },
        },
      ],
    });
    assert.ok(parsed);
    assert.equal(parsed!.distanceKm, 3.1);
    assert.equal(parsed!.durationMin, 8);
    assert.equal(parsed!.path.length, 3);
  });

  it("sums all matchings (Gumenyuk/Mykhailiv: gaps → multiple segments)", () => {
    // Previously only matchings[0] was used → 0.55 km instead of ~15.7.
    const parsed = parseOsrmMatchResponse({
      code: "Ok",
      matchings: [
        {
          distance: 550,
          duration: 120,
          geometry: {
            type: "LineString",
            coordinates: [
              [30.52, 50.45],
              [30.521, 50.451],
            ],
          },
        },
        {
          distance: 40,
          duration: 30,
          geometry: {
            type: "LineString",
            coordinates: [
              [30.53, 50.46],
              [30.531, 50.461],
            ],
          },
        },
        {
          distance: 230,
          duration: 60,
          geometry: {
            type: "LineString",
            coordinates: [
              [30.54, 50.47],
              [30.541, 50.471],
            ],
          },
        },
        {
          distance: 14880,
          duration: 1800,
          geometry: {
            type: "LineString",
            coordinates: [
              [30.55, 50.48],
              [30.56, 50.49],
              [30.57, 50.5],
            ],
          },
        },
      ],
    });
    assert.ok(parsed);
    assert.equal(parsed!.distanceKm, 15.7);
    assert.equal(parsed!.durationMin, 34);
    assert.equal(parsed!.path.length, 9);
  });

  it("returns null for NoMatch", () => {
    assert.equal(parseOsrmMatchResponse({ code: "NoMatch" }), null);
  });

  it("returns null when matchings empty", () => {
    assert.equal(parseOsrmMatchResponse({ code: "Ok", matchings: [] }), null);
  });
});

describe("parseOsrmNearestResponse", () => {
  it("parses Ok waypoint location as lat/lng", () => {
    const p = parseOsrmNearestResponse({
      code: "Ok",
      waypoints: [{ location: [30.5234, 50.4501], distance: 12.5, name: "Street" }],
    });
    assert.deepEqual(p, { lat: 50.4501, lng: 30.5234 });
  });

  it("returns null for non-Ok or missing location", () => {
    assert.equal(parseOsrmNearestResponse({ code: "NoSegment" }), null);
    assert.equal(parseOsrmNearestResponse({ code: "Ok", waypoints: [{}] }), null);
  });
});

describe("routeWaypointsCacheKey", () => {
  it("differs for raw courtyard pin vs snapped street coords", () => {
    const origin = { lat: 50.45, lng: 30.52 };
    const dest = { lat: 50.46, lng: 30.53 };
    const raw = routeWaypointsCacheKey(origin, [], dest, { snapTag: "nearest_v1" });
    const snapped = routeWaypointsCacheKey(
      { lat: 50.4502, lng: 30.5201 },
      [],
      dest,
      { snapTag: "nearest_v1" },
    );
    assert.notEqual(raw, snapped);
  });

  it("includes snap tag so pre/post nearest caches do not collide", () => {
    const o = { lat: 50.45, lng: 30.52 };
    const d = { lat: 50.46, lng: 30.53 };
    assert.notEqual(
      routeWaypointsCacheKey(o, [], d),
      routeWaypointsCacheKey(o, [], d, { snapTag: "nearest_v1" }),
    );
  });
});
