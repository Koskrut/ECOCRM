import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { OsrmRoutingService } from "../osrm-routing.service";

describe("OsrmRoutingService.routeLeg continue_straight", () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];

  afterEach(() => {
    globalThis.fetch = originalFetch;
    urls.length = 0;
  });

  function mockOkRoute() {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            code: "Ok",
            routes: [
              {
                distance: 1000,
                duration: 120,
                geometry: {
                  type: "LineString",
                  coordinates: [
                    [30.52, 50.45],
                    [30.53, 50.46],
                  ],
                },
              },
            ],
          };
        },
        async text() {
          return "";
        },
      } as Response;
    }) as typeof fetch;
  }

  it("adds continue_straight=true when intermediates are present", async () => {
    mockOkRoute();
    const svc = new OsrmRoutingService();
    await svc.routeLeg({
      origin: { lat: 50.45, lng: 30.52 },
      destination: { lat: 50.47, lng: 30.54 },
      intermediates: [{ lat: 50.46, lng: 30.53 }],
    });
    assert.equal(urls.length, 1);
    assert.match(urls[0]!, /continue_straight=true/);
  });

  it("omits continue_straight for plain A→B", async () => {
    mockOkRoute();
    const svc = new OsrmRoutingService();
    await svc.routeLeg({
      origin: { lat: 50.45, lng: 30.52 },
      destination: { lat: 50.47, lng: 30.54 },
      intermediates: [],
    });
    assert.equal(urls.length, 1);
    assert.equal(urls[0]!.includes("continue_straight"), false);
  });
});

describe("OsrmRoutingService.nearestPoint", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns snapped lat/lng from /nearest", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      assert.match(String(input), /\/nearest\/v1\/car\//);
      return {
        ok: true,
        status: 200,
        async json() {
          return { code: "Ok", waypoints: [{ location: [30.521, 50.451], distance: 8 }] };
        },
        async text() {
          return "";
        },
      } as Response;
    }) as typeof fetch;

    const svc = new OsrmRoutingService();
    const p = await svc.nearestPoint({ lat: 50.45, lng: 30.52 });
    assert.deepEqual(p, { lat: 50.451, lng: 30.521 });
  });
});
