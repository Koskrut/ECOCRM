export type PublicOrderAttribution = {
  fromAds: boolean;
  platform: string | null;
  campaignName: string | null;
  adSetName: string | null;
  adName: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  fbclid: string | null;
};

function text(row: Record<string, unknown>, key: string): string | null {
  const value = row[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Card and report view. Cookies stay in the table and are not sent to the CRM UI. */
export function publicOrderAttribution(value: unknown): PublicOrderAttribution | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  return {
    fromAds: row.countsTowardAds === true,
    platform: text(row, "platform"),
    campaignName: text(row, "campaignName") || text(row, "displayName"),
    adSetName: text(row, "adSetName"),
    adName: text(row, "adName"),
    utmSource: text(row, "utmSource"),
    utmMedium: text(row, "utmMedium"),
    utmCampaign: text(row, "utmCampaign"),
    utmContent: text(row, "utmContent"),
    fbclid: text(row, "fbclid"),
  };
}
