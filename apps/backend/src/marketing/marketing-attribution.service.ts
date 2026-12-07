import { Injectable, Logger } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { META_DIRECT_LABEL } from "./marketing.constants";
import {
  checkoutClick,
  describeStoreAttribution,
  matchMarketingLink,
  readClickFromSourceMeta,
  resolveMarketingAttribution,
  type ClickTouch,
} from "./marketing-attribution";

function clip(value: string | null | undefined, max: number): string | null {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function jsonOrNull(value: unknown): Prisma.InputJsonValue | typeof Prisma.JsonNull {
  if (!value || typeof value !== "object" || Array.isArray(value)) return Prisma.JsonNull;
  return value as Prisma.InputJsonValue;
}

@Injectable()
export class MarketingAttributionService {
  private readonly logger = new Logger(MarketingAttributionService.name);

  constructor(private readonly prisma: PrismaService) {}

  async attributeLead(
    leadId: string,
    extra?: { direct?: { adId?: string | null; campaignId?: string | null; adsetId?: string | null; adName?: string | null } },
  ): Promise<void> {
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      include: { attribution: true, marketingTouch: true },
    });
    if (!lead) return;

    const links = await this.prisma.marketingLink.findMany();
    const campaigns = await this.prisma.marketingEntity.findMany({
      where: { level: "CAMPAIGN" },
      select: { externalId: true },
    });
    const click = readClickFromSourceMeta(lead.sourceMeta);
    const link = matchMarketingLink(click, links);
    const stored = lead.marketingTouch;
    const direct =
      extra?.direct?.adId
        ? extra.direct
        : stored?.resolvedFrom === "meta_direct" && stored.adExternalId
          ? {
              adId: stored.adExternalId,
              campaignId: stored.campaignExternalId,
              adsetId: stored.adSetExternalId,
              adName: stored.displayName === META_DIRECT_LABEL ? null : stored.displayName,
            }
          : null;

    const decision = resolveMarketingAttribution({
      channel: lead.channel,
      metaForm: lead.attribution
        ? {
            campaignId: lead.attribution.campaignId,
            adsetId: lead.attribution.adsetId,
            adId: lead.attribution.adId,
            campaignName: lead.attribution.campaignName,
            adName: lead.attribution.adName,
          }
        : null,
      direct,
      click,
      link,
      knownCampaignIds: campaigns.map((row) => row.externalId),
    });

    await this.prisma.marketingLeadTouch.upsert({
      where: { leadId },
      create: {
        leadId,
        platform: decision.platform,
        campaignExternalId: decision.campaignExternalId,
        adSetExternalId: decision.adSetExternalId,
        adExternalId: decision.adExternalId,
        clickId: decision.clickId,
        linkId: decision.linkId,
        displayName: decision.displayName,
        countsTowardAds: decision.countsTowardAds,
        resolvedFrom: decision.resolvedFrom,
      },
      update: {
        platform: decision.platform,
        campaignExternalId: decision.campaignExternalId,
        adSetExternalId: decision.adSetExternalId,
        adExternalId: decision.adExternalId,
        clickId: decision.clickId,
        linkId: decision.linkId,
        displayName: decision.displayName,
        countsTowardAds: decision.countsTowardAds,
        resolvedFrom: decision.resolvedFrom,
      },
    });

  }

  async rememberDirect(
    leadId: string,
    referral: { adId?: string | null; campaignId?: string | null; adsetId?: string | null; adName?: string | null },
  ): Promise<void> {
    if (!referral.adId?.trim()) return;
    await this.attributeLead(leadId, { direct: referral });
  }

  /**
   * Store checkout does not create a lead. The visit is stored on the order.
   * A paid click also gets a PURCHASE row for the marketing module.
   * Status stays SKIPPED: Meta Purchase is already sent by store CAPI.
   */
  async rememberStoreOrder(input: {
    orderId: string;
    valueAmount: number;
    valueCurrency: string;
    fbp?: string | null;
    fbc?: string | null;
    fbclid?: string | null;
    eventSourceUrl?: string | null;
    attribution?: unknown;
  }): Promise<void> {
    const snapshot = asRecord(input.attribution);
    const click = checkoutClick({ fbclid: input.fbclid, fbc: input.fbc, attribution: snapshot });
    const [links, campaigns, entities] = await Promise.all([
      this.prisma.marketingLink.findMany(),
      this.prisma.marketingEntity.findMany({ where: { level: "CAMPAIGN" }, select: { externalId: true } }),
      this.prisma.marketingEntity.findMany({
        where: { level: { in: ["CAMPAIGN", "AD_SET", "AD"] } },
        select: { platform: true, level: true, externalId: true, parentExternalId: true, name: true },
      }),
    ]);
    const decision = resolveMarketingAttribution({
      click,
      link: matchMarketingLink(click, links),
      knownCampaignIds: campaigns.map((row) => row.externalId),
    });
    const named = describeStoreAttribution({
      decision,
      click,
      entities: entities.map((entity) => ({
        platform: entity.platform,
        level: entity.level,
        externalId: entity.externalId,
        parentExternalId: entity.parentExternalId,
        name: entity.name,
      })),
    });
    const pageUrl = clip(typeof snapshot?.pageUrl === "string" ? snapshot.pageUrl : null, 2000);
    const data = {
      fbp: clip(input.fbp, 500),
      fbc: clip(input.fbc, 500),
      fbclid: clip(click?.fbclid, 500),
      gclid: clip(click?.gclid, 500),
      ttclid: clip(click?.ttclid, 500),
      utmSource: clip(click?.utmSource, 300),
      utmMedium: clip(click?.utmMedium, 300),
      utmCampaign: clip(click?.utmCampaign, 300),
      utmContent: clip(click?.utmContent, 300),
      utmTerm: clip(click?.utmTerm, 300),
      referrer: clip(click?.referrer ?? (typeof snapshot?.referrer === "string" ? snapshot.referrer : null), 2000),
      pageUrl: pageUrl ?? clip(input.eventSourceUrl, 2000),
      firstTouch: jsonOrNull(snapshot?.firstTouch),
      latestTouch: jsonOrNull(snapshot?.latestTouch),
      platform: decision.platform,
      campaignExternalId: named.campaignExternalId,
      adSetExternalId: named.adSetExternalId,
      adExternalId: named.adExternalId,
      campaignName: named.campaignName,
      adSetName: named.adSetName,
      adName: named.adName,
      displayName: named.displayName,
      countsTowardAds: decision.countsTowardAds,
      resolvedFrom: decision.resolvedFrom,
    };
    await this.prisma.orderAttribution.upsert({
      where: { orderId: input.orderId },
      create: { orderId: input.orderId, ...data },
      update: data,
    });

    if (!decision.countsTowardAds || !decision.platform || decision.platform === "OTHER") return;
    const amount = Number(input.valueAmount);
    try {
      await this.prisma.marketingConversion.create({
        data: {
          platform: decision.platform,
          kind: "PURCHASE",
          status: "SKIPPED",
          idempotencyKey: `store-purchase:${input.orderId}`,
          orderId: input.orderId,
          valueAmount: Number.isFinite(amount) ? new Prisma.Decimal(amount.toFixed(2)) : null,
          valueCurrency: clip(input.valueCurrency, 8),
          skippedReason: "store_checkout",
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return;
      throw error;
    }
  }

  async backfill(limit = 200): Promise<number> {
    const leads = await this.prisma.lead.findMany({
      where: { marketingTouch: null },
      select: { id: true },
      orderBy: { createdAt: "desc" },
      take: limit,
    });
    for (const lead of leads) {
      try {
        await this.attributeLead(lead.id);
      } catch (error) {
        this.logger.warn(`attribute ${lead.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return leads.length;
  }

  clickFromUnknown(value: unknown): ClickTouch | null {
    return readClickFromSourceMeta(value);
  }
}
