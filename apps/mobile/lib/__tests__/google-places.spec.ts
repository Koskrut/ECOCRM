const assert = require("node:assert/strict");
const { describe, it } = require("node:test");

const { buildPlaceDetailsUrl } = require("../google-places");

describe("google-places buildPlaceDetailsUrl", () => {
  it("defaults languageCode=uk and regionCode=UA", () => {
    const url = buildPlaceDetailsUrl("ChIJ_test_place");
    assert.match(url, /languageCode=uk/);
    assert.match(url, /regionCode=UA/);
    assert.match(url, /places\/ChIJ_test_place\?/);
    assert.match(url, /formattedAddress/);
  });

  it("respects language/region overrides", () => {
    const url = buildPlaceDetailsUrl("abc", {
      languageCode: "en",
      regionCode: "US",
    });
    assert.match(url, /languageCode=en/);
    assert.match(url, /regionCode=US/);
  });
});
