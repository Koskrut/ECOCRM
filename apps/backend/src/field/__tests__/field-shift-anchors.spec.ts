import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  SHIFT_HOME_NEAR_M,
  isNearHome,
  parseClientLatLng,
  parseClientLatLngDetailed,
  suggestDestinationKind,
  suggestOriginKind,
  uaFieldLatLngOrNull,
} from "../field-shift-anchors.util";

const home = { lat: 50.45, lng: 30.52 };

describe("field-shift-anchors", () => {
  it("SHIFT_HOME_NEAR_M is 1 km", () => {
    assert.equal(SHIFT_HOME_NEAR_M, 1000);
  });

  it("parseClientLatLng rejects Lima REB spoof (out_of_region)", () => {
    const detailed = parseClientLatLngDetailed({ lat: -12.039, lng: -77.04 });
    assert.equal(detailed.point, null);
    assert.equal(detailed.rejectReason, "out_of_region");
    assert.equal(parseClientLatLng({ lat: -12.039, lng: -77.04 }), null);
  });

  it("parseClientLatLng accepts Odessa coords", () => {
    const p = parseClientLatLng({ lat: 46.48, lng: 30.73 });
    assert.ok(p);
    assert.equal(p!.lat, 46.48);
  });

  it("uaFieldLatLngOrNull drops stored out-of-UA anchors", () => {
    assert.equal(uaFieldLatLngOrNull(-12.039, -77.04), null);
    assert.ok(uaFieldLatLngOrNull(46.48, 30.73));
  });

  it("suggestOriginKind: GPS near garage → HOME", () => {
    const near = { lat: 50.4505, lng: 30.5205 };
    assert.equal(suggestOriginKind(near, home), "HOME");
    assert.equal(isNearHome(near, home), true);
  });

  it("suggestOriginKind: GPS far → CURRENT", () => {
    const far = { lat: 50.5, lng: 30.6 };
    assert.equal(suggestOriginKind(far, home), "CURRENT");
    assert.equal(isNearHome(far, home), false);
  });

  it("suggestDestinationKind: last GPS near garage → HOME", () => {
    const near = { lat: 50.4502, lng: 30.5201 };
    assert.equal(suggestDestinationKind(near, home), "HOME");
  });

  it("suggestDestinationKind: far → CURRENT", () => {
    const far = { lat: 49.8, lng: 30.1 };
    assert.equal(suggestDestinationKind(far, home), "CURRENT");
  });

  it("no GPS + garage → HOME default", () => {
    assert.equal(suggestOriginKind(null, home), "HOME");
    assert.equal(suggestDestinationKind(null, home), "HOME");
  });
});
