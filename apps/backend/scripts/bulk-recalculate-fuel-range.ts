/**
 * Force-recalculate FuelDayReport rows for a date range (optional owner).
 * Dry-run by default — prints old → new km/amount without writing. Pass --apply to write.
 *
 * Frozen statuses (SUBMITTED/APPROVED/PAID) are skipped for writes; dry-run still shows
 * what v3 would compute if the row were editable.
 *
 * Usage (from apps/backend):
 *   npx ts-node scripts/bulk-recalculate-fuel-range.ts --from=2026-12-01 --to=2026-12-08
 *   npx ts-node scripts/bulk-recalculate-fuel-range.ts --from=2026-12-01 --to=2026-12-08 --owner=<id> --apply
 *   npx ts-node scripts/bulk-recalculate-fuel-range.ts --from=2026-12-01 --to=2026-12-08 --drafts-only --apply
 */

import "dotenv/config";
import { FuelCompensationStatus } from "@prisma/client";
import { NestFactory } from "@nestjs/core";

import { AppModule } from "../src/app.module";
import { isFrozenFuelStatus } from "../src/field/field-fuel-day";
import { FieldFuelService } from "../src/field/field-fuel.service";
import { PrismaService } from "../src/prisma/prisma.service";

function parseArgs(argv: string[]) {
  const out = {
    apply: false,
    draftsOnly: false,
    from: null as string | null,
    to: null as string | null,
    owner: null as string | null,
  };
  for (const a of argv) {
    if (a === "--apply") out.apply = true;
    else if (a === "--drafts-only") out.draftsOnly = true;
    else if (a.startsWith("--from=")) out.from = a.slice("--from=".length);
    else if (a.startsWith("--to=")) out.to = a.slice("--to=".length);
    else if (a.startsWith("--owner=")) out.owner = a.slice("--owner=".length);
  }
  return out;
}

function ymdFromDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.from || !args.to) {
    console.error(
      "Required: --from=YYYY-MM-DD --to=YYYY-MM-DD [--owner=id] [--drafts-only] [--apply]",
    );
    process.exit(1);
  }

  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ["error", "warn"],
  });
  const prisma = app.get(PrismaService);
  const fuel = app.get(FieldFuelService);

  try {
    const where: {
      date: { gte: Date; lte: Date };
      ownerId?: string;
      compensationStatus?: FuelCompensationStatus | { in: FuelCompensationStatus[] };
    } = {
      date: {
        gte: new Date(`${args.from}T00:00:00.000Z`),
        lte: new Date(`${args.to}T23:59:59.999Z`),
      },
    };
    if (args.owner) where.ownerId = args.owner;
    if (args.draftsOnly) {
      where.compensationStatus = {
        in: [FuelCompensationStatus.DRAFT, FuelCompensationStatus.REJECTED],
      };
    }

    const reports = await prisma.fuelDayReport.findMany({
      where,
      select: {
        ownerId: true,
        date: true,
        compensationKm: true,
        amountEstimated: true,
        metricsSource: true,
        compensationStatus: true,
      },
      orderBy: [{ ownerId: "asc" }, { date: "asc" }],
    });

    console.log(
      `[bulk-recalculate-fuel] mode=${args.apply ? "APPLY" : "DRY-RUN"} policy=visits_floor_gps_capped_v4_1 reports=${reports.length}`,
    );

    let done = 0;
    let skippedFrozen = 0;
    for (const r of reports) {
      const dateStr = ymdFromDate(r.date);
      const frozen = isFrozenFuelStatus(r.compensationStatus);
      const preview = await fuel.recalculateForOwner(r.ownerId, dateStr, {
        dryRun: true,
        createIfMissing: false,
      });
      const newKm = preview?.report.compensationKm ?? null;
      const newAmount = preview?.report.amountEstimated ?? null;
      const reason =
        (preview?.report.calculationSnapshot as { payoutReason?: string } | null)?.payoutReason ??
        "?";

      console.log(
        `${args.apply && !frozen ? "" : "[dry-run] "}` +
          `owner=${r.ownerId} date=${dateStr} status=${r.compensationStatus} ` +
          `km ${r.compensationKm ?? "null"} → ${newKm ?? "null"} ` +
          `amount ${r.amountEstimated ?? "null"} → ${newAmount ?? "null"} ` +
          `reason=${reason}`,
      );

      if (args.apply) {
        if (frozen) {
          skippedFrozen += 1;
          continue;
        }
        await fuel.recalculateForOwner(r.ownerId, dateStr);
        done += 1;
      }
    }

    console.log(
      args.apply
        ? `Recalculated ${done} report(s); skipped frozen ${skippedFrozen}.`
        : "Dry run complete. Pass --apply to write editable rows (DRAFT/REJECTED).",
    );
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
