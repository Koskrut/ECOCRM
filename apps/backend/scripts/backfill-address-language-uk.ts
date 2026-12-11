/**
 * Re-fetch Google Places / reverse-geocode address strings into Ukrainian (`uk`).
 * Dry-run by default. Pass `--apply` to write.
 *
 * Scope:
 *   Visit.addressText (via lat/lng reverse; Visit has no googlePlaceId)
 *   Company.address / Contact.address / Lead.address
 *   CompanyAddress.addressText / ContactAddress.addressText
 *
 * Candidates: Latin/EN Google-style text, or rows with googlePlaceId and non-Cyrillic text.
 * Skips already-Cyrillic and NP/warehouse-looking strings.
 *
 * Usage (from apps/backend):
 *   npx ts-node scripts/backfill-address-language-uk.ts
 *   npx ts-node scripts/backfill-address-language-uk.ts --limit=50
 *   npx ts-node scripts/backfill-address-language-uk.ts --apply
 *   npx ts-node scripts/backfill-address-language-uk.ts --apply --limit=100
 *
 * Maps key: SystemSetting id `google_maps` → value.mapsApiKey, or env GOOGLE_MAPS_API_KEY.
 *
 * Docker:
 *   docker compose -f docker-compose.prod.yml exec backend \
 *     npx ts-node scripts/backfill-address-language-uk.ts --limit=20
 */

import path from "node:path";
import dotenv from "dotenv";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import {
  hasCyrillic,
  shouldBackfillAddressUk,
} from "../src/common/address-language-uk.util";

const PLACES_BASE = "https://places.googleapis.com/v1";
const GEOCODE_BASE = "https://maps.googleapis.com/maps/api/geocode/json";
const GOOGLE_MAPS_SETTING_ID = "google_maps";

function loadEnvFiles(): void {
  if (process.env.DATABASE_URL?.trim()) return;
  const candidates = [
    path.join(__dirname, "..", ".env"),
    path.join(__dirname, "..", "..", ".env"),
    path.join(__dirname, "..", "..", "..", ".env"),
  ];
  for (const p of candidates) {
    dotenv.config({ path: p });
    if (process.env.DATABASE_URL?.trim()) return;
  }
}

loadEnvFiles();

function parseArgs(argv: string[]) {
  const out = { apply: false, limit: null as number | null };
  for (const a of argv) {
    if (a === "--apply") out.apply = true;
    else if (a.startsWith("--limit=")) {
      const n = Number(a.slice("--limit=".length));
      if (Number.isFinite(n) && n > 0) out.limit = Math.floor(n);
    }
  }
  return out;
}

type ResolvedAddress = { formattedAddress: string; source: "details" | "reverse" };

async function fetchPlaceDetailsUk(
  mapsApiKey: string,
  placeId: string,
): Promise<string | null> {
  const id = placeId.replace(/^places\//, "");
  const params = new URLSearchParams({
    fields: "formattedAddress",
    languageCode: "uk",
    regionCode: "UA",
  });
  const res = await fetch(`${PLACES_BASE}/places/${encodeURIComponent(id)}?${params}`, {
    method: "GET",
    headers: {
      "X-Goog-Api-Key": mapsApiKey,
      "X-Goog-FieldMask": "formattedAddress",
    },
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { formattedAddress?: string };
  const addr = data.formattedAddress?.trim();
  return addr || null;
}

async function reverseGeocodeUk(
  mapsApiKey: string,
  lat: number,
  lng: number,
): Promise<string | null> {
  const params = new URLSearchParams({
    latlng: `${lat},${lng}`,
    language: "uk",
    region: "ua",
    key: mapsApiKey,
  });
  const res = await fetch(`${GEOCODE_BASE}?${params}`);
  if (!res.ok) return null;
  const data = (await res.json()) as {
    status?: string;
    results?: Array<{ formatted_address?: string }>;
  };
  if (data.status !== "OK") return null;
  const addr = data.results?.[0]?.formatted_address?.trim();
  return addr || null;
}

async function resolveUkAddress(
  mapsApiKey: string,
  opts: {
    googlePlaceId?: string | null;
    lat?: number | null;
    lng?: number | null;
  },
): Promise<ResolvedAddress | null> {
  if (opts.googlePlaceId?.trim()) {
    const formattedAddress = await fetchPlaceDetailsUk(mapsApiKey, opts.googlePlaceId.trim());
    if (formattedAddress && hasCyrillic(formattedAddress)) {
      return { formattedAddress, source: "details" };
    }
    // Details returned Latin or empty — try reverse if coords exist
  }
  if (
    opts.lat != null &&
    opts.lng != null &&
    Number.isFinite(opts.lat) &&
    Number.isFinite(opts.lng)
  ) {
    const formattedAddress = await reverseGeocodeUk(mapsApiKey, opts.lat, opts.lng);
    if (formattedAddress && hasCyrillic(formattedAddress)) {
      return { formattedAddress, source: "reverse" };
    }
  }
  return null;
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

type Candidate = {
  entity: string;
  id: string;
  addressText: string;
  googlePlaceId?: string | null;
  lat?: number | null;
  lng?: number | null;
  update: (newAddress: string) => Promise<void>;
};

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!process.env.DATABASE_URL?.trim()) {
    console.error("DATABASE_URL is required");
    process.exit(1);
  }

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

  let updated = 0;
  let skipped = 0;
  let failed = 0;
  let examined = 0;

  try {
    const mapsRow = await prisma.systemSetting.findUnique({
      where: { id: GOOGLE_MAPS_SETTING_ID },
    });
    const mapsValue = (mapsRow?.value ?? {}) as { mapsApiKey?: string };
    const mapsApiKey =
      (typeof mapsValue.mapsApiKey === "string" && mapsValue.mapsApiKey.trim()) ||
      process.env.GOOGLE_MAPS_API_KEY?.trim() ||
      "";
    if (!mapsApiKey) {
      console.error(
        "No Google Maps API key (SystemSetting google_maps.mapsApiKey or GOOGLE_MAPS_API_KEY)",
      );
      process.exit(1);
    }

    const candidates: Candidate[] = [];

    const visits = await prisma.visit.findMany({
      where: { addressText: { not: null } },
      select: { id: true, addressText: true, lat: true, lng: true },
    });
    for (const v of visits) {
      if (!shouldBackfillAddressUk({ addressText: v.addressText })) continue;
      candidates.push({
        entity: "Visit",
        id: v.id,
        addressText: v.addressText!,
        lat: v.lat,
        lng: v.lng,
        update: async (addressText) => {
          await prisma.visit.update({ where: { id: v.id }, data: { addressText } });
        },
      });
    }

    const companies = await prisma.company.findMany({
      where: { address: { not: null } },
      select: { id: true, address: true, googlePlaceId: true, lat: true, lng: true },
    });
    for (const c of companies) {
      if (
        !shouldBackfillAddressUk({
          addressText: c.address,
          googlePlaceId: c.googlePlaceId,
        })
      ) {
        continue;
      }
      candidates.push({
        entity: "Company",
        id: c.id,
        addressText: c.address!,
        googlePlaceId: c.googlePlaceId,
        lat: c.lat,
        lng: c.lng,
        update: async (address) => {
          await prisma.company.update({ where: { id: c.id }, data: { address } });
        },
      });
    }

    const companyAddresses = await prisma.companyAddress.findMany({
      select: {
        id: true,
        addressText: true,
        googlePlaceId: true,
        lat: true,
        lng: true,
      },
    });
    for (const a of companyAddresses) {
      if (
        !shouldBackfillAddressUk({
          addressText: a.addressText,
          googlePlaceId: a.googlePlaceId,
        })
      ) {
        continue;
      }
      candidates.push({
        entity: "CompanyAddress",
        id: a.id,
        addressText: a.addressText,
        googlePlaceId: a.googlePlaceId,
        lat: a.lat,
        lng: a.lng,
        update: async (addressText) => {
          await prisma.companyAddress.update({ where: { id: a.id }, data: { addressText } });
        },
      });
    }

    const contacts = await prisma.contact.findMany({
      where: { address: { not: null } },
      select: { id: true, address: true, googlePlaceId: true, lat: true, lng: true },
    });
    for (const c of contacts) {
      if (
        !shouldBackfillAddressUk({
          addressText: c.address,
          googlePlaceId: c.googlePlaceId,
        })
      ) {
        continue;
      }
      candidates.push({
        entity: "Contact",
        id: c.id,
        addressText: c.address!,
        googlePlaceId: c.googlePlaceId,
        lat: c.lat,
        lng: c.lng,
        update: async (address) => {
          await prisma.contact.update({ where: { id: c.id }, data: { address } });
        },
      });
    }

    const contactAddresses = await prisma.contactAddress.findMany({
      select: {
        id: true,
        addressText: true,
        googlePlaceId: true,
        lat: true,
        lng: true,
      },
    });
    for (const a of contactAddresses) {
      if (
        !shouldBackfillAddressUk({
          addressText: a.addressText,
          googlePlaceId: a.googlePlaceId,
        })
      ) {
        continue;
      }
      candidates.push({
        entity: "ContactAddress",
        id: a.id,
        addressText: a.addressText,
        googlePlaceId: a.googlePlaceId,
        lat: a.lat,
        lng: a.lng,
        update: async (addressText) => {
          await prisma.contactAddress.update({ where: { id: a.id }, data: { addressText } });
        },
      });
    }

    const leads = await prisma.lead.findMany({
      where: { address: { not: null } },
      select: { id: true, address: true, googlePlaceId: true, lat: true, lng: true },
    });
    for (const l of leads) {
      if (
        !shouldBackfillAddressUk({
          addressText: l.address,
          googlePlaceId: l.googlePlaceId,
        })
      ) {
        continue;
      }
      candidates.push({
        entity: "Lead",
        id: l.id,
        addressText: l.address!,
        googlePlaceId: l.googlePlaceId,
        lat: l.lat,
        lng: l.lng,
        update: async (address) => {
          await prisma.lead.update({ where: { id: l.id }, data: { address } });
        },
      });
    }

    const workList = args.limit ? candidates.slice(0, args.limit) : candidates;
    console.log(
      `Candidates: ${candidates.length}` +
        (args.limit ? ` (processing ${workList.length} due to --limit)` : "") +
        `; mode=${args.apply ? "APPLY" : "DRY-RUN"}`,
    );

    for (const c of workList) {
      examined += 1;
      try {
        const resolved = await resolveUkAddress(mapsApiKey, c);
        if (!resolved || resolved.formattedAddress === c.addressText) {
          skipped += 1;
          console.log(`[skip] ${c.entity} ${c.id}: no uk result`);
        } else {
          console.log(
            `[${args.apply ? "update" : "dry"}] ${c.entity} ${c.id} (${resolved.source}):`,
          );
          console.log(`  old: ${c.addressText}`);
          console.log(`  new: ${resolved.formattedAddress}`);
          if (args.apply) {
            await c.update(resolved.formattedAddress);
          }
          updated += 1;
        }
      } catch (err) {
        failed += 1;
        console.error(`[fail] ${c.entity} ${c.id}:`, err);
      }
      await sleep(80);
    }

    console.log(
      `Done. examined=${examined} wouldUpdateOrUpdated=${updated} skipped=${skipped} failed=${failed} apply=${args.apply}`,
    );
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
