import assert from "node:assert/strict";
import test from "node:test";
import {
  capCodByDebt,
  codAmountMismatchesDebtUah,
  isNpCodMoneyTransferStatusCode,
  isPreConfirmedOrderStage,
  pickSharedTtnCodTargetOrderId,
} from "../np-cod.util";

test("codAmountMismatchesDebtUah allows zero and within 1 UAH", () => {
  assert.equal(codAmountMismatchesDebtUah(0, 100), false);
  assert.equal(codAmountMismatchesDebtUah(100, 100), false);
  assert.equal(codAmountMismatchesDebtUah(100.5, 100), false);
  assert.equal(codAmountMismatchesDebtUah(102, 100), true);
});

test("capCodByDebt never exceeds remaining debt", () => {
  assert.equal(capCodByDebt(120, 100), 100);
  assert.equal(capCodByDebt(80, 100), 80);
  assert.equal(capCodByDebt(50, 0), 0);
});

test("isNpCodMoneyTransferStatusCode recognizes 10 and 11", () => {
  assert.equal(isNpCodMoneyTransferStatusCode("10"), true);
  assert.equal(isNpCodMoneyTransferStatusCode("11"), true);
  assert.equal(isNpCodMoneyTransferStatusCode("9"), false);
});

test("isPreConfirmedOrderStage covers NEW / awaiting / null", () => {
  assert.equal(isPreConfirmedOrderStage(null), true);
  assert.equal(isPreConfirmedOrderStage("NEW"), true);
  assert.equal(isPreConfirmedOrderStage("AWAITING_STOCK"), true);
  assert.equal(isPreConfirmedOrderStage("AWAITING_PAYMENT"), true);
  assert.equal(isPreConfirmedOrderStage("CONFIRMED"), false);
  assert.equal(isPreConfirmedOrderStage("SHIPPED"), false);
});

test("pickSharedTtnCodTargetOrderId prefers confirmed order over unconfirmed sibling", () => {
  assert.equal(
    pickSharedTtnCodTargetOrderId([
      {
        id: "unconfirmed",
        orderStage: "AWAITING_STOCK",
        debtAmount: 500,
        isTtnSource: false,
        createdAt: "2026-01-02T00:00:00.000Z",
      },
      {
        id: "confirmed",
        orderStage: "CONFIRMED",
        debtAmount: 500,
        isTtnSource: true,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ]),
    "confirmed",
  );
});

test("pickSharedTtnCodTargetOrderId skips pre-confirmed-only shared TTNs", () => {
  assert.equal(
    pickSharedTtnCodTargetOrderId([
      { id: "a", orderStage: "NEW", debtAmount: 100 },
      { id: "b", orderStage: "AWAITING_STOCK", debtAmount: 200 },
    ]),
    null,
  );
});

test("pickSharedTtnCodTargetOrderId prefers later stage then TTN source", () => {
  assert.equal(
    pickSharedTtnCodTargetOrderId([
      {
        id: "confirmed",
        orderStage: "CONFIRMED",
        debtAmount: 100,
        isTtnSource: true,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "shipped",
        orderStage: "SHIPPED",
        debtAmount: 100,
        isTtnSource: false,
        createdAt: "2026-01-02T00:00:00.000Z",
      },
    ]),
    "shipped",
  );
});
