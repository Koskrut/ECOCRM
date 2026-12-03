import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import {
  InventorySnapshotSource,
  InventorySnapshotStatus,
  ProductKind,
} from "@prisma/client";
import * as XLSX from "xlsx";
import { PrismaService } from "../prisma/prisma.service";
import {
  isOneCStockPivotSheet,
  normalizeSnapshotSku,
  parseOneCStockPivotSheet,
  parseSnapshotQty,
} from "./inventory-snapshot-1c.util";

export { normalizeSnapshotSku } from "./inventory-snapshot-1c.util";

type SnapshotEntry = {
  skuRaw: string;
  skuNormalized: string;
  qty: number;
  warehouseRaw?: string | null;
};

function normalizeHeader(v: unknown): string {
  return String(v ?? "").trim().toLowerCase();
}

/**
 * Keep only rows whose SKU is a planning kit or an active-BOM component (semi-finished).
 * Irrelevant 1C stock lines are dropped.
 */
/** Case-insensitive key so a 1C article matches the catalog SKU. */
export function snapshotSkuKey(value: string): string {
  return normalizeSnapshotSku(value).toLowerCase();
}

/**
 * Lookup keys for one stock cell.
 * An integer 1C code also matches without leading zeros and without a trailing `.0`.
 * Articles such as `07.040` stay as written.
 */
export function planningCodeLookupKeys(value: string): string[] {
  const key = snapshotSkuKey(value);
  if (!key) return [];
  const keys = new Set<string>([key]);
  if (/^\d+(?:\.0+)?$/.test(key)) {
    const asInt = String(Math.trunc(Number(key)));
    keys.add(asInt);
    keys.add(asInt.replace(/^0+/, "") || "0");
  }
  return [...keys];
}

/** Integer 1C nomenclature code (3–12 digits). Articles and warehouse labels are not codes. */
export function canonicalNomenclatureCode(value: string): string | null {
  const key = snapshotSkuKey(value);
  if (!/^\d+(?:\.0+)?$/.test(key)) return null;
  const asInt = String(Math.trunc(Number(key))).replace(/^0+/, "") || "0";
  return /^\d{3,12}$/.test(asInt) ? asInt : null;
}

export type PlanningIndexProduct = {
  id: string;
  sku: string;
  externalCode?: string | null;
  code1c?: string | null;
};

export function readProductCode1c(characteristics: unknown): string | null {
  if (!characteristics || typeof characteristics !== "object" || Array.isArray(characteristics)) {
    return null;
  }
  const raw = (characteristics as Record<string, unknown>).code_1c;
  if (raw == null) return null;
  const text = String(raw).trim();
  return text.length > 0 ? text : null;
}

/**
 * Active kits and BOM components.
 * Article is indexed first, so it wins over another product's 1C code.
 * Then Product.externalCode and characteristics.code_1c.
 */
export function buildPlanningProductIndex(products: PlanningIndexProduct[]): Map<string, string> {
  const index = new Map<string, string>();
  const add = (raw: string | null | undefined, id: string) => {
    for (const key of planningCodeLookupKeys(raw ?? "")) {
      if (!index.has(key)) index.set(key, id);
    }
  };
  for (const product of products) add(product.sku, product.id);
  for (const product of products) add(product.externalCode, product.id);
  for (const product of products) add(product.code1c, product.id);
  return index;
}

export function productIdForSnapshotSku(
  skuNormalized: string,
  index: Map<string, string>,
): string | null {
  for (const key of planningCodeLookupKeys(skuNormalized)) {
    const id = index.get(key);
    if (id) return id;
  }
  return null;
}

export const SKIPPED_PART_CODE_SAMPLE_LIMIT = 20;

export type PartitionedSnapshotEntries<T> = {
  kept: T[];
  skippedIrrelevant: number;
  /** Unpivoted cells whose key is a 1C code with no product card. */
  skippedPartRows: number;
  skippedPartCodeCount: number;
  skippedPartCodes: string[];
};

/**
 * Keep rows that match an article, externalCode, or code_1c.
 * Numeric codes that match nothing are reported, not folded into skippedIrrelevant.
 */
export function partitionPlanningSnapshotEntries<T extends { skuNormalized: string }>(
  entries: T[],
  index: Map<string, string>,
): PartitionedSnapshotEntries<T> {
  const kept: T[] = [];
  let skippedIrrelevant = 0;
  let skippedPartRows = 0;
  const seenCodes = new Set<string>();
  const sample: string[] = [];
  for (const entry of entries) {
    if (productIdForSnapshotSku(entry.skuNormalized, index)) {
      kept.push(entry);
      continue;
    }
    const code = canonicalNomenclatureCode(entry.skuNormalized);
    if (code) {
      skippedPartRows += 1;
      if (!seenCodes.has(code)) {
        seenCodes.add(code);
        if (sample.length < SKIPPED_PART_CODE_SAMPLE_LIMIT) sample.push(code);
      }
      continue;
    }
    skippedIrrelevant += 1;
  }
  return {
    kept,
    skippedIrrelevant,
    skippedPartRows,
    skippedPartCodeCount: seenCodes.size,
    skippedPartCodes: sample,
  };
}

export function filterPlanningRelevantEntries<T extends { skuNormalized: string }>(
  entries: T[],
  relevantSkus: Set<string>,
): { kept: T[]; skippedIrrelevant: number } {
  const keys = new Set([...relevantSkus].map((sku) => snapshotSkuKey(sku)));
  const kept: T[] = [];
  let skippedIrrelevant = 0;
  for (const entry of entries) {
    if (keys.has(snapshotSkuKey(entry.skuNormalized))) {
      kept.push(entry);
    } else {
      skippedIrrelevant += 1;
    }
  }
  return { kept, skippedIrrelevant };
}

function toPlanningIndexProduct(product: {
  id: string;
  sku: string;
  externalCode: string | null;
  characteristics: unknown;
}): PlanningIndexProduct {
  return {
    id: product.id,
    sku: product.sku,
    externalCode: product.externalCode,
    code1c: readProductCode1c(product.characteristics),
  };
}

@Injectable()
export class InventorySnapshotService {
  constructor(private readonly prisma: PrismaService) {}

  parseFile(buffer: Buffer): SnapshotEntry[] {
    const wb = XLSX.read(buffer, { type: "buffer" });
    const first = wb.SheetNames[0];
    if (!first) return [];
    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[first], {
      header: 1,
      defval: "",
      raw: true,
    }) as unknown[][];
    if (rows.length < 2) return [];

    if (isOneCStockPivotSheet(rows)) {
      return parseOneCStockPivotSheet(rows);
    }

    return this.parseFlatSheet(rows);
  }

  private parseFlatSheet(rows: unknown[][]): SnapshotEntry[] {
    const headers = rows[0].map(normalizeHeader);
    const articleIdx = headers.findIndex(
      (h) =>
        h === "артикул" ||
        h === "sku" ||
        h === "article" ||
        h.includes("номенклатура.артикул") ||
        h.includes("артикул"),
    );
    const codeIdx = headers.findIndex(
      (h) =>
        h === "код" ||
        h.includes("код 1") ||
        h.includes("код1") ||
        h.includes("номенклатура.код") ||
        h === "externalcode" ||
        h === "external code",
    );
    const skuIdx = articleIdx >= 0 ? articleIdx : codeIdx;
    const qtyIdx = headers.findIndex(
      (h) =>
        h === "остаток" ||
        h === "qty" ||
        h === "quantity" ||
        h === "stock" ||
        h.includes("кількість") ||
        h.includes("количество"),
    );
    const whIdx = headers.findIndex(
      (h) =>
        h === "склад" ||
        h === "warehouse" ||
        h === "warehousecode" ||
        h === "warehouse_code" ||
        h === "warehouse name",
    );
    if (skuIdx < 0 || qtyIdx < 0) {
      throw new BadRequestException(
        "Expected 1C stock report (SKU × warehouses) or flat columns: SKU + qty/stock",
      );
    }
    const out: SnapshotEntry[] = [];
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (!Array.isArray(row)) continue;
      let skuRaw = articleIdx >= 0 ? String(row[articleIdx] ?? "").trim() : "";
      if (!normalizeSnapshotSku(skuRaw) && codeIdx >= 0) {
        skuRaw = String(row[codeIdx] ?? "").trim();
      }
      const skuNormalized = normalizeSnapshotSku(skuRaw);
      if (!skuNormalized) continue;
      const qty = parseSnapshotQty(row[qtyIdx]);
      if (qty <= 0) continue;
      const warehouseRaw = whIdx >= 0 ? String(row[whIdx] ?? "").trim() || null : null;
      out.push({ skuRaw, skuNormalized, qty, warehouseRaw });
    }
    return out;
  }

  /**
   * Active kits and BOM components, keyed by article, externalCode, and code_1c.
   * Article wins over another product's 1C code when both normalize the same.
   */
  async getPlanningProductIndex(): Promise<Map<string, string>> {
    const [kits, bomLines] = await Promise.all([
      this.prisma.product.findMany({
        where: { kind: ProductKind.KIT, isActive: true },
        select: { id: true, sku: true, externalCode: true, characteristics: true },
      }),
      this.prisma.kitBomLine.findMany({
        where: { bom: { isActive: true } },
        select: {
          component: {
            select: { id: true, sku: true, externalCode: true, characteristics: true },
          },
        },
      }),
    ]);
    const products: PlanningIndexProduct[] = [];
    for (const kit of kits) products.push(toPlanningIndexProduct(kit));
    for (const line of bomLines) products.push(toPlanningIndexProduct(line.component));
    return buildPlanningProductIndex(products);
  }

  async createStagedFromFile(params: {
    fileBuffer: Buffer;
    importedById: string;
    note?: string;
  }) {
    const allEntries = this.parseFile(params.fileBuffer);
    if (allEntries.length === 0) throw new BadRequestException("No valid rows found");

    const productByKey = await this.getPlanningProductIndex();
    if (productByKey.size === 0) {
      throw new BadRequestException(
        "No planning SKUs configured. Import kit BOMs first (kits + component parts).",
      );
    }

    const {
      kept: filteredEntries,
      skippedIrrelevant,
      skippedPartRows,
      skippedPartCodeCount,
      skippedPartCodes,
    } = partitionPlanningSnapshotEntries(allEntries, productByKey);
    if (filteredEntries.length === 0) {
      throw new BadRequestException(
        `File has ${allEntries.length} rows, but none match planning kits or BOM components. Check BOM and product kinds.`,
      );
    }

    // Merge duplicate (sku, warehouse) cells so availability sums stay correct.
    const merged = new Map<string, SnapshotEntry>();
    for (const entry of filteredEntries) {
      const key = `${entry.skuNormalized}||${entry.warehouseRaw?.trim() ?? ""}`;
      const prev = merged.get(key);
      if (prev) {
        prev.qty += entry.qty;
      } else {
        merged.set(key, {
          ...entry,
          warehouseRaw: entry.warehouseRaw?.trim() || null,
        });
      }
    }
    const entries = Array.from(merged.values());

    const whRawSet = Array.from(
      new Set(
        entries
          .map((e) => e.warehouseRaw?.trim() ?? "")
          .filter((v) => v.length > 0),
      ),
    );
    const warehouses =
      whRawSet.length > 0
        ? await this.prisma.warehouse.findMany({
            where: {
              OR: [{ name: { in: whRawSet } }, { externalCode: { in: whRawSet } }],
            },
            select: { id: true, name: true, externalCode: true },
          })
        : [];
    const warehouseByRaw = new Map<string, string>();
    for (const wh of warehouses) {
      warehouseByRaw.set(wh.name.trim(), wh.id);
      if (wh.externalCode) warehouseByRaw.set(wh.externalCode.trim(), wh.id);
    }

    const snapshot = await this.prisma.inventorySnapshot.create({
      data: {
        source: InventorySnapshotSource.FILE_UPLOAD,
        status: InventorySnapshotStatus.STAGED,
        importedById: params.importedById,
        note: params.note ?? null,
        lines: {
          create: entries.map((e) => {
            const warehouseRaw = e.warehouseRaw?.trim() || null;
            return {
              skuRaw: e.skuNormalized,
              qty: e.qty,
              productId: productIdForSnapshotSku(e.skuNormalized, productByKey),
              warehouseRaw,
              warehouseId: warehouseRaw ? (warehouseByRaw.get(warehouseRaw) ?? null) : null,
            };
          }),
        },
      },
      include: { lines: true },
    });

    const unresolvedSku = entries
      .filter((e) => !productIdForSnapshotSku(e.skuNormalized, productByKey))
      .map((e) => e.skuNormalized);
    const unresolvedWarehouses = entries
      .filter((e) => {
        const wh = e.warehouseRaw?.trim();
        return Boolean(wh && !warehouseByRaw.has(wh));
      })
      .map((e) => e.warehouseRaw!.trim());

    return {
      snapshot,
      rowsInFile: allEntries.length,
      keptRows: entries.length,
      skippedIrrelevant,
      skippedPartRows,
      skippedPartCodeCount,
      skippedPartCodes,
      relevantSkuCount: productByKey.size,
      unresolvedSku: Array.from(new Set(unresolvedSku)),
      unresolvedWarehouses: Array.from(new Set(unresolvedWarehouses)),
    };
  }

  async list(limit = 20) {
    return this.prisma.inventorySnapshot.findMany({
      orderBy: { importedAt: "desc" },
      take: Math.min(Math.max(limit, 1), 100),
      include: { _count: { select: { lines: true } } },
    });
  }

  async latestPosted() {
    return this.prisma.inventorySnapshot.findFirst({
      where: { status: InventorySnapshotStatus.POSTED },
      orderBy: { postedAt: "desc" },
      include: { lines: true },
    });
  }

  async postSnapshot(id: string, userId: string) {
    const snapshot = await this.prisma.inventorySnapshot.findUnique({
      where: { id },
      include: { lines: true },
    });
    if (!snapshot) throw new NotFoundException("Snapshot not found");
    if (snapshot.status === InventorySnapshotStatus.VOID) {
      throw new BadRequestException("Cannot post VOID snapshot");
    }
    if (snapshot.status === InventorySnapshotStatus.POSTED) return snapshot;
    const postedAt = new Date();
    return this.prisma.$transaction(async (tx) => {
      await tx.inventorySnapshot.updateMany({
        where: {
          id: { not: id },
          status: InventorySnapshotStatus.POSTED,
        },
        data: { status: InventorySnapshotStatus.VOID },
      });
      return tx.inventorySnapshot.update({
        where: { id },
        data: {
          status: InventorySnapshotStatus.POSTED,
          postedAt,
          postedById: userId,
        },
        include: { lines: true },
      });
    });
  }
}
