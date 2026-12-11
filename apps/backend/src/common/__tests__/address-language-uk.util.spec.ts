import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  hasCyrillic,
  looksLikeLatinGoogleAddress,
  looksLikeNovaPoshtaOrWarehouseAddress,
  shouldBackfillAddressUk,
} from "../address-language-uk.util";

describe("address-language-uk.util", () => {
  it("detects Cyrillic", () => {
    assert.equal(hasCyrillic("бульв. Слави, 45, Дніпро"), true);
    assert.equal(hasCyrillic("Slavy Blvd, 45"), false);
  });

  it("detects Latin Google addresses", () => {
    assert.equal(
      looksLikeLatinGoogleAddress(
        "Slavy Blvd, 45, Dnipro, Dnipropetrovs'ka oblast, Ukraine",
      ),
      true,
    );
    assert.equal(looksLikeLatinGoogleAddress("бульв. Слави, 45, Дніпро"), false);
  });

  it("skips NP / warehouse refs", () => {
    assert.equal(looksLikeNovaPoshtaOrWarehouseAddress("Відділення НП №12"), true);
    assert.equal(
      shouldBackfillAddressUk({ addressText: "Nova Poshta warehouse 5" }),
      false,
    );
  });

  it("shouldBackfill: placeId without Cyrillic", () => {
    assert.equal(
      shouldBackfillAddressUk({
        addressText: "Some Street 1",
        googlePlaceId: "ChIJabc",
      }),
      true,
    );
    assert.equal(
      shouldBackfillAddressUk({
        addressText: "вул. Слави, 45",
        googlePlaceId: "ChIJabc",
      }),
      false,
    );
  });
});
