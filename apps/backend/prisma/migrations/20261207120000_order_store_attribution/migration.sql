-- Store checkout visit snapshot and a marketing conversion row for the order.

CREATE TABLE "OrderAttribution" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "fbp" TEXT,
    "fbc" TEXT,
    "fbclid" TEXT,
    "gclid" TEXT,
    "ttclid" TEXT,
    "utmSource" TEXT,
    "utmMedium" TEXT,
    "utmCampaign" TEXT,
    "utmContent" TEXT,
    "utmTerm" TEXT,
    "referrer" TEXT,
    "pageUrl" TEXT,
    "firstTouch" JSONB,
    "latestTouch" JSONB,
    "platform" "MarketingPlatform",
    "campaignExternalId" TEXT,
    "adSetExternalId" TEXT,
    "adExternalId" TEXT,
    "campaignName" TEXT,
    "adSetName" TEXT,
    "adName" TEXT,
    "displayName" TEXT,
    "countsTowardAds" BOOLEAN NOT NULL DEFAULT false,
    "resolvedFrom" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OrderAttribution_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "OrderAttribution_orderId_key" ON "OrderAttribution"("orderId");
CREATE INDEX "OrderAttribution_countsTowardAds_platform_idx" ON "OrderAttribution"("countsTowardAds", "platform");
CREATE INDEX "OrderAttribution_platform_campaignExternalId_idx" ON "OrderAttribution"("platform", "campaignExternalId");

ALTER TABLE "OrderAttribution" ADD CONSTRAINT "OrderAttribution_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "MarketingConversion" ADD COLUMN "orderId" TEXT;
CREATE INDEX "MarketingConversion_orderId_idx" ON "MarketingConversion"("orderId");
ALTER TABLE "MarketingConversion" ADD CONSTRAINT "MarketingConversion_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE SET NULL ON UPDATE CASCADE;
