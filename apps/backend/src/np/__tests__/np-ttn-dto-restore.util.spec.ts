import assert from "node:assert/strict";
import test from "node:test";
import { restoreNpFinancialFieldsFromRaw } from "../np-ttn-dto-restore.util";
import type { CreateNpTtnDto } from "../dto/create-np-ttn.dto";

test("restores afterpaymentOnGoodsCost when stripped from DTO", () => {
  const dto = {} as CreateNpTtnDto;
  restoreNpFinancialFieldsFromRaw(dto, { afterpaymentOnGoodsCost: 1250.5 });
  assert.equal(dto.afterpaymentOnGoodsCost, 1250.5);
});

test("does not overwrite existing positive afterpayment", () => {
  const dto = { afterpaymentOnGoodsCost: 100 } as CreateNpTtnDto;
  restoreNpFinancialFieldsFromRaw(dto, { afterpaymentOnGoodsCost: 999 });
  assert.equal(dto.afterpaymentOnGoodsCost, 100);
});

test("restores payerType and paymentMethod from raw", () => {
  const dto = {} as CreateNpTtnDto;
  restoreNpFinancialFieldsFromRaw(dto, {
    payerType: "Sender",
    paymentMethod: "NonCash",
  });
  assert.equal(dto.payerType, "Sender");
  assert.equal(dto.paymentMethod, "NonCash");
});

test("ignores non-positive afterpayment in raw", () => {
  const dto = {} as CreateNpTtnDto;
  restoreNpFinancialFieldsFromRaw(dto, { afterpaymentOnGoodsCost: 0 });
  assert.equal(dto.afterpaymentOnGoodsCost, undefined);
});
