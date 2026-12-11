import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_PLACES_LANGUAGE_CODE,
  DEFAULT_PLACES_REGION_CODE,
  buildPlaceDetailsUrl,
  mergeFormattedAddressWithUserDetail,
} from "../googlePlacesNew";

test("Places language/region defaults are uk / UA", () => {
  assert.equal(DEFAULT_PLACES_LANGUAGE_CODE, "uk");
  assert.equal(DEFAULT_PLACES_REGION_CODE, "UA");
});

test("buildPlaceDetailsUrl defaults languageCode=uk and regionCode=UA", () => {
  const url = buildPlaceDetailsUrl("ChIJ_test_place");
  assert.match(url, /languageCode=uk/);
  assert.match(url, /regionCode=UA/);
  assert.match(url, /places\/ChIJ_test_place\?/);
  assert.match(url, /formattedAddress/);
});

test("buildPlaceDetailsUrl respects overrides", () => {
  const url = buildPlaceDetailsUrl("abc", {
    languageCode: "en",
    regionCode: "US",
  });
  assert.match(url, /languageCode=en/);
  assert.match(url, /regionCode=US/);
});

test("mergeFormattedAddressWithUserDetail keeps house number from user input", () => {
  const merged = mergeFormattedAddressWithUserDetail(
    "бульвар Слави 45",
    "бульвар Слави, Дніпро, Дніпропетровська область, Україна",
  );
  assert.match(merged, /45/);
  assert.match(merged, /бульвар Слави/);
});

test("mergeFormattedAddressWithUserDetail returns api when user empty", () => {
  assert.equal(mergeFormattedAddressWithUserDetail("", "вул. Хрещатик, Київ"), "вул. Хрещатик, Київ");
});
