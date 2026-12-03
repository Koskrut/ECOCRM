import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  isOneCStockPivotSheet,
  parseOneCStockPivotSheet,
  parseSnapshotQty,
} from "../inventory-snapshot-1c.util";
import {
  buildPlanningProductIndex,
  partitionPlanningSnapshotEntries,
} from "../inventory-snapshot.service";

test("parseSnapshotQty handles 1C number formats", () => {
  assert.equal(parseSnapshotQty(12.9), 12);
  assert.equal(parseSnapshotQty("1,816.500"), 1816);
  assert.equal(parseSnapshotQty("1.816,5"), 1816);
  assert.equal(parseSnapshotQty(""), 0);
  assert.equal(parseSnapshotQty(-3), 0);
});

test("parseOneCStockPivotSheet unpivots warehouses and skips totals", () => {
  const rows: unknown[][] = [
    ["Товари на складах"],
    [
      "Номенклатура.Артикул ",
      "12 Склад Suprex",
      "44 Склад Готової продукції (СУПРЕКС)",
      "Підсумок",
    ],
    ["", "Кількість", "Кількість", "Кількість"],
    ["", "Кінцевий залишок", "Кінцевий залишок", "Кінцевий залишок"],
    ["", 100, 200, 300],
    ["01.010", 2, "", 2],
    ["ST-RC-AN", "", 12, 12],
    ["Підсумок", 2, 12, 14],
  ];

  assert.equal(isOneCStockPivotSheet(rows), true);
  const parsed = parseOneCStockPivotSheet(rows);
  assert.equal(parsed.length, 2);
  assert.deepEqual(
    parsed.map((e) => ({ sku: e.skuNormalized, qty: e.qty, wh: e.warehouseRaw })),
    [
      { sku: "01.010", qty: 2, wh: "12 Склад Suprex" },
      { sku: "ST-RC-AN", qty: 12, wh: "44 Склад Готової продукції (СУПРЕКС)" },
    ],
  );
});

test("1C code pivot matches kit externalCode and part code_1c, and reports an unmapped part code", () => {
  const rows: unknown[][] = [
    ["Товари на складах"],
    [
      "Номенклатура.Код",
      "39 ABM Склад Напівфабрикатів",
      "40 ABM Склад Готової продукції",
      "Підсумок",
    ],
    ["", "Кількість", "Кількість", "Кількість"],
    [1017287, 7, 7, 14],
    [6795, 774, 62, 836],
    [8800001, 3, 1, 4],
    ["Підсумок", 784, 70, 854],
  ];

  const parsed = parseOneCStockPivotSheet(rows);
  const index = buildPlanningProductIndex([
    { id: "kit-07040", sku: "07.040", externalCode: "1017287", code1c: "1017287" },
    { id: "part-base", sku: "ST-BLX-TB-1.5x5.5", externalCode: null, code1c: "6795" },
  ]);
  const partitioned = partitionPlanningSnapshotEntries(parsed, index);

  assert.deepEqual(
    partitioned.kept.map((entry) => ({
      sku: entry.skuNormalized,
      qty: entry.qty,
      wh: entry.warehouseRaw,
      productId: index.get(entry.skuNormalized),
    })),
    [
      { sku: "1017287", qty: 7, wh: "39 ABM Склад Напівфабрикатів", productId: "kit-07040" },
      { sku: "1017287", qty: 7, wh: "40 ABM Склад Готової продукції", productId: "kit-07040" },
      { sku: "6795", qty: 774, wh: "39 ABM Склад Напівфабрикатів", productId: "part-base" },
      { sku: "6795", qty: 62, wh: "40 ABM Склад Готової продукції", productId: "part-base" },
    ],
  );
  assert.equal(partitioned.skippedIrrelevant, 0);
  assert.equal(partitioned.skippedPartRows, 2);
  assert.deepEqual(partitioned.skippedPartCodes, ["8800001"]);
});

test("part stock also matches Product.externalCode when code_1c is empty", () => {
  const rows: unknown[][] = [
    [
      "Номенклатура.Код",
      "39 ABM Склад Напівфабрикатів",
      "40 ABM Склад Готової продукції",
    ],
    [6795, 774, 62],
  ];
  const parsed = parseOneCStockPivotSheet(rows);
  const index = buildPlanningProductIndex([
    { id: "part-base", sku: "ST-BLX-TB-1.5x5.5", externalCode: "6795", code1c: null },
  ]);
  const partitioned = partitionPlanningSnapshotEntries(parsed, index);
  assert.equal(partitioned.skippedPartRows, 0);
  assert.equal(partitioned.kept.length, 2);
  assert.equal(index.get("6795"), "part-base");
});

test("pivot with both code and article columns reads the article", () => {
  const rows: unknown[][] = [
    [
      "Номенклатура.Код",
      "Номенклатура.Артикул",
      "39 ABM Склад Напівфабрикатів",
    ],
    [6795, "ST-BLX-TB-1.5x5.5", 10],
    [1017287, "07.040", 14],
  ];
  const parsed = parseOneCStockPivotSheet(rows);
  assert.deepEqual(
    parsed.map((entry) => entry.skuNormalized),
    ["ST-BLX-TB-1.5x5.5", "07.040"],
  );
});

test("part nomenclature migration keeps the verified 1C codes and does not copy the kit code", () => {
  const sql = readFileSync(
    path.join(
      __dirname,
      "../../../prisma/migrations/20261203140000_part_nomenclature_codes/migration.sql",
    ),
    "utf8",
  );
  assert.match(sql, /\('ST-BLX-TB-1\.5x5\.5', '6795'\)/);
  assert.match(sql, /\('ST-BLX-SF-TB-M1\.6', '6796'\)/);
  assert.equal(sql.includes("1017287"), false);
  assert.equal(sql.includes("'07.040'"), false);
  assert.match(sql, /p\.kind = 'PART'/);
});
