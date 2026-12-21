import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import type { DeliveryMethod, PaymentMethod, PaymentType } from "@prisma/client";
import type { OrderFinancialStatus, OrderStage } from "@prisma/client";
import {
  ActivityType,
  CustomFieldEntityType,
  Prisma,
  OrderPaymentStatus,
  OrderSource,
  OrderStatus,
  ReservationStatus,
  UserRole,
} from "@prisma/client";
import type { AuthUser } from "../auth/auth.types";
import { computePaymentStatus, isPaymentClosed } from "./order-payment-guards";
import { computeOrderDebtAndCredit } from "../payments/order-finance.utils";
import { OrderMaterialReservationService } from "./order-material-reservation.service";
import {
  assertWarehouseOrderItemQtyUpdate,
  assertWarehouseOrderMutation,
  assertWarehouseOrderUpdate,
  assertWarehouseSplitByStock,
  assertWarehouseStageTransition,
  WAREHOUSE_FULFILLMENT_QUEUE_STAGES,
} from "./order-warehouse-role";
import { assertManagerStageCap } from "./order-manager-stage-cap";
import { IntegrationPortsService } from "../integration-ports/integration-ports.service";
import { CustomFieldsService } from "../custom-fields/custom-fields.service";
import { PrismaService } from "../prisma/prisma.service";
import { SettingsService } from "../settings/settings.service";
import { computeOrderExchangeRate, getBaseCurrency } from "../common/currency.util";
import {
  nextExchangeRateIfChanged,
  shouldRefreshExchangeRateOnStageChange,
} from "./order-exchange-rate";
import { WarehousesService } from "../warehouses/warehouses.service";
import type { AddOrderItemDto } from "./dto/add-order-item.dto";
import type { CreateOrderDto } from "./dto/create-order.dto";
import type { ListOrdersQueryDto } from "./dto/list-orders-query.dto";
import {
  buildOrderOverduePaymentsWhere,
  buildStuckOrdersBaseWhere,
  filterStuckOrders,
  isOrderAttentionPreset,
  resolveOrderAttentionPeriod,
  shouldPrePaginateStuckIds,
  STUCK_ORDERS_CANDIDATE_CAP,
} from "./orders-attention.util";
import type { UpdateOrderDto } from "./dto/update-order.dto";
import {
  computeFinancialStatusFromOrder,
  financialBoardDefaultWhere,
  financialDueSoonWhere,
  financialOverdueWhere,
  financialStatusListWhere,
  legacyStatusToOrderStage,
  legacyStatusesForOrderStages,
  orderStageToDeliveryStatus,
  orderStageToLegacyStatus,
} from "./order-status-sync.mapper";
import {
  assertContactExternalCodeToLeaveNew,
  orderHasTtnRecord,
} from "./order-stage-prerequisites";
import { validateOrderStageTransition } from "./order-stage-transitions";
import { assertOrderReadyForCompletion, getOrderCompletionBlockers } from "./order-completion-guards";
import { defaultOrderOwnerFromClient } from "./order-owner-from-client";
import { computeFxVarianceSnapshot } from "./fx-variance.utils";
import {
  documentDigitSearch,
  orderItemProductSearchFilter,
} from "./orders-list-search.util";
import {
  computeOrderStockReadiness,
  type OrderStockReadiness,
} from "./order-stock-readiness";
import { OrdersPipelineConfigService } from "./pipeline/orders-pipeline-config.service";
import { WorkflowDomainEmitterService } from "../workflows/workflow-domain-emitter.service";
import { OrderSaleAssignedNotifierService } from "../notifications/order-sale-assigned-notifier.service";
import { OrderWarehouseNotifierService } from "../notifications/order-warehouse-notifier.service";
import {
  computeLinePricing,
  findPromoDefinition,
  parsePromoType,
  pricesMatch,
  sumQtyForSamePrice,
  type OrderPromoDefinition,
  type OrderPromoType,
} from "./order-line-total.utils";
import { computeReturnAdjustmentAmount } from "../order-returns/order-return-adjustment.utils";
import { countsTowardOrderReturnAdjustment } from "../order-returns/order-return-mis-pick.utils";
import { OrderReturnsService } from "../order-returns/order-returns.service";
import { syncMisPickOutboundForReplacementOrder } from "../order-returns/order-return-replacement.utils";
import { PICKUP_AUTO_SHIP_REASON, PICKUP_AUTO_SHIP_WHERE } from "./pickup-auto-ship.util";
import { kyivInstantRangeFromQuery } from "../crm-timezone";
import { publicOrderAttribution } from "./order-store-attribution";
import { ModuleIds } from "../modules/module-ids";
import { ModuleStateService } from "../modules/module-state.service";
import { RiskPolicyService } from "../risk/risk-policy.service";
import {
  SerialNormalizeError,
  enteringShipmentRequiresSerials,
  normalizeSerial,
  serialKey,
  serialNormalizeMessage,
  serialQtyGapMessage,
  serialsEditableAtStage,
} from "./order-item-serials";

const ORDER_INCLUDE = {
  company: true,
  client: true,
  contact: true,
  bankAccount: { select: { id: true, name: true } },
  warehouse: { select: { id: true, name: true } },
  items: {
    include: {
      product: true,
      serials: {
        select: { id: true, serial: true },
        orderBy: { createdAt: "asc" as const },
      },
    },
  },
  ttns: { orderBy: { createdAt: "desc" as const } },
  shipments: {
    orderBy: { createdAt: "desc" as const },
    include: {
      items: true,
      ttns: { orderBy: { createdAt: "desc" as const } },
    },
  },
  storeAttribution: true,
  parentOrder: { select: { id: true, orderNumber: true } },
  childOrders: {
    select: { id: true, orderNumber: true, orderStage: true },
    orderBy: { createdAt: "asc" as const },
  },
} as const;

/** Stages where splitting would conflict with shipment / closure. */
const SPLIT_BLOCKED_ORDER_STAGES: OrderStage[] = [
  "SHIPPED",
  "AWAITING_RECEIPT",
  "RECEIVED",
  "COMPLETED",
  "CANCELED",
  "REFUSED",
  "RETURN_IN_PROGRESS",
  "FULLY_RETURNED",
];

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly warehousesService: WarehousesService,
    private readonly settings: SettingsService,
    private readonly integrations: IntegrationPortsService,
    private readonly ordersPipelineConfig: OrdersPipelineConfigService,
    private readonly workflowEmitter: WorkflowDomainEmitterService,
    private readonly warehouseNotifier: OrderWarehouseNotifierService,
    private readonly saleAssignedNotifier: OrderSaleAssignedNotifierService,
    private readonly materialReservations: OrderMaterialReservationService,
    @Optional() private readonly orderReturns?: OrderReturnsService,
    @Optional() @Inject(RiskPolicyService) private readonly riskPolicy?: RiskPolicyService,
    @Optional() @Inject(ModuleStateService) private readonly modules?: ModuleStateService,
    @Optional() private readonly customFields?: CustomFieldsService,
  ) {}

  private num(v: unknown, fallback = 0) {
    const n = typeof v === "string" ? Number(v) : (v as number);
    return Number.isFinite(n) ? n : fallback;
  }

  private async contactOwnerId(
    contactId: string,
    db: Prisma.TransactionClient | PrismaService,
  ): Promise<string | null> {
    const contact = await db.contact.findUnique({
      where: { id: contactId },
      select: { ownerId: true },
    });
    return contact?.ownerId ?? null;
  }

  private async enforceDeferredRiskGate(input: {
    contactId?: string | null;
    companyId?: string | null;
    orderId?: string;
    totalAmount: number;
    requestedById?: string;
  }) {
    if (!this.riskPolicy || !this.modules) return;
    const effective = await this.modules.isEffective(ModuleIds.RiskManagement);
    if (!effective) return;
    const evaluation = await this.riskPolicy.evaluateDeferredGate({
      contactId: input.contactId,
      companyId: input.companyId,
      orderId: input.orderId,
      totalAmount: input.totalAmount,
      paymentType: "DEFERRED",
      requestedById: input.requestedById,
      persistDecision: false,
    });
    if (evaluation.outcome === "BLOCK") {
      const reason = evaluation.reasons[0]?.explanationUk ?? "Credit risk gate blocked deferred payment";
      throw new BadRequestException(reason);
    }
    if (evaluation.outcome === "REQUIRE_APPROVAL") {
      const approved = await this.riskPolicy.hasApprovedDeferredDecision({
        contactId: input.contactId,
        companyId: input.companyId,
        orderId: input.orderId,
        totalAmount: input.totalAmount,
      });
      if (!approved) {
        throw new BadRequestException(
          "Потрібне схвалення кредитного ризику в Risk hub перед збереженням відстрочки",
        );
      }
    }
  }

  private assertAllowedDiscountPercent(discountPercent: number, percents: readonly number[]): void {
    if (discountPercent === 0) return;
    if (!percents.includes(discountPercent)) {
      throw new BadRequestException(
        `Discount ${discountPercent}% is not allowed. Allowed: ${percents.join(", ")}%`,
      );
    }
  }

  private assertAllowedPromo(promoType: OrderPromoType | null, enabledIds: readonly string[]): void {
    if (!promoType) return;
    if (!enabledIds.includes(promoType)) {
      throw new BadRequestException(`Promo ${promoType} is not enabled`);
    }
  }

  private resolveItemPricing(input: {
    qty: number;
    price: number;
    discountPercent: number;
    promoType: OrderPromoType | null;
    dropInapplicable?: boolean;
    eligibilityQty?: number;
    catalog?: readonly OrderPromoDefinition[] | null;
  }) {
    try {
      return computeLinePricing(
        input.qty,
        input.price,
        input.discountPercent,
        input.promoType,
        {
          dropInapplicable: input.dropInapplicable,
          eligibilityQty: input.eligibilityQty,
          catalog: input.catalog,
        },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Invalid promo";
      throw new BadRequestException(msg);
    }
  }

  /**
   * A pay-ratio promotion applies to every line with the same unit price.
   * Reprices the group, or clears the promo when quantity drops below its minimum.
   */
  private async syncGroupedPricePromo(
    orderId: string,
    price: number,
    mode: "apply" | "refresh" | "clear",
    promoId: string | null,
    catalog: readonly OrderPromoDefinition[],
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<void> {
    const items = await db.orderItem.findMany({ where: { orderId } });
    const group = items.filter((it) => pricesMatch(it.price, price));
    if (group.length === 0) return;

    const groupQty = sumQtyForSamePrice(group, price);
    const targetId =
      mode === "refresh"
        ? (group
            .map((it) => it.promoType)
            .find((id) => !!id && findPromoDefinition(id, catalog)?.kind === "pay_ratio") ?? null)
        : promoId;
    if (!targetId) return;
    const def = findPromoDefinition(targetId, catalog);
    if (!def || def.kind !== "pay_ratio") return;

    if (mode === "clear" || (mode === "refresh" && groupQty < def.minQty)) {
      for (const it of group) {
        if (it.promoType !== targetId) continue;
        const pricing = this.resolveItemPricing({
          qty: it.qty,
          price: it.price,
          discountPercent: 0,
          promoType: null,
          catalog,
        });
        await db.orderItem.update({
          where: { id: it.id },
          data: {
            discountPercent: pricing.discountPercent,
            promoType: null,
            lineTotal: pricing.lineTotal,
          },
        });
      }
      return;
    }

    if (mode === "apply" && groupQty < def.minQty) {
      throw new BadRequestException(
        `Акція «${def.name}» доступна від ${def.minQty} шт сумарно за однаковою ціною (зараз ${groupQty})`,
      );
    }

    if (mode === "apply" || (mode === "refresh" && groupQty >= def.minQty)) {
      const apply = mode === "apply" || group.some((it) => it.promoType === targetId);
      if (!apply && mode === "refresh") return;

      for (const it of group) {
        const pricing = this.resolveItemPricing({
          qty: it.qty,
          price: it.price,
          discountPercent: 0,
          promoType: targetId,
          eligibilityQty: groupQty,
          catalog,
        });
        await db.orderItem.update({
          where: { id: it.id },
          data: {
            discountPercent: 0,
            promoType: pricing.promoType,
            lineTotal: pricing.lineTotal,
          },
        });
      }
    }
  }

  /** Contacts a manager may see orders for (matches contacts.service access rules). */
  private managedContactWhere(actorId: string): Prisma.ContactWhereInput {
    return { OR: [{ ownerId: actorId }, { ownerId: null }] };
  }

  /** Store checkout pool owner (orders not yet tied to a region manager). */
  private storePoolOwnerId(): string | null {
    return process.env.STORE_OWNER_ID?.trim() || null;
  }

  /** Orders visible to a field manager in list/detail (owner, unassigned store, managed contacts/companies). */
  private managerOrderVisibilityWhere(actorId: string): Prisma.OrderWhereInput {
    const managedContact = this.managedContactWhere(actorId);
    const or: Prisma.OrderWhereInput[] = [
      { ownerId: actorId },
      { contact: { is: managedContact } },
      { client: { is: managedContact } },
      { company: { is: { ownerId: actorId } } },
    ];
    const storePool = this.storePoolOwnerId();
    if (storePool) {
      or.push({ orderSource: OrderSource.STORE, ownerId: storePool });
    }
    return { OR: or };
  }

  private managerCanAccessOrder(
    order: {
      ownerId: string | null;
      orderSource?: OrderSource | null;
      contact?: { ownerId: string | null } | null;
      client?: { ownerId: string | null } | null;
      company?: { ownerId: string | null } | null;
    },
    actorId: string,
  ): boolean {
    if (order.ownerId === actorId) return true;
    const storePool = this.storePoolOwnerId();
    if (order.orderSource === OrderSource.STORE && storePool && order.ownerId === storePool) {
      return true;
    }
    for (const contact of [order.contact, order.client]) {
      if (contact && (!contact.ownerId || contact.ownerId === actorId)) return true;
    }
    if (order.company?.ownerId === actorId) return true;
    return false;
  }

  private async managerCanAccessOrderById(orderId: string, actorId: string): Promise<boolean> {
    const count = await this.prisma.order.count({
      where: { id: orderId, AND: [this.managerOrderVisibilityWhere(actorId)] },
    });
    return count > 0;
  }

  /** MANAGER: own orders, unassigned store orders, and orders on managed contacts/companies. */
  private async assertOrderAccess(
    order: {
      id?: string;
      ownerId: string | null;
      orderSource?: OrderSource | null;
      contact?: { ownerId: string | null } | null;
      client?: { ownerId: string | null } | null;
      company?: { ownerId: string | null } | null;
    },
    actor: AuthUser,
  ): Promise<void> {
    if (actor.role !== UserRole.MANAGER) return;
    if (this.managerCanAccessOrder(order, actor.id)) return;
    if (order.id && (await this.managerCanAccessOrderById(order.id, actor.id))) return;
    throw new ForbiddenException("You can only access orders assigned to you");
  }

  private effectiveOrderIdForTtn(row: {
    orderId: string | null;
    shipment: { orderId: string } | null;
  }): string | null {
    return row.orderId ?? row.shipment?.orderId ?? null;
  }

  /**
   * For the given order IDs, returns for each order whether any TTN is shared and
   * a list of other order IDs linked by the same TTN number.
   */
  private async computeTtnSharedAcrossOrdersMeta(
    orderIds: string[],
  ): Promise<Map<string, { shared: boolean; relatedOrderIds: string[] }>> {
    const out = new Map<string, { shared: boolean; relatedOrderIds: string[] }>();
    for (const id of orderIds) out.set(id, { shared: false, relatedOrderIds: [] });
    if (orderIds.length === 0) return out;

    const pageTtns = await this.prisma.orderTtn.findMany({
      where: {
        OR: [{ orderId: { in: orderIds } }, { shipment: { orderId: { in: orderIds } } }],
      },
      select: {
        documentNumber: true,
        orderId: true,
        shipment: { select: { orderId: true } },
      },
    });

    const rawDocNumbers = Array.from(
      new Set(
        pageTtns
          .map((t) => t.documentNumber)
          .filter((d) => d != null && String(d).trim().length > 0) as string[],
      ),
    );

    if (rawDocNumbers.length === 0) return out;

    const allRows = await this.prisma.orderTtn.findMany({
      where: { documentNumber: { in: rawDocNumbers } },
      select: {
        documentNumber: true,
        orderId: true,
        shipment: { select: { orderId: true } },
      },
    });

    const orderIdsByNorm = new Map<string, Set<string>>();
    for (const t of allRows) {
      const oid = this.effectiveOrderIdForTtn(t);
      if (!oid) continue;
      const norm = String(t.documentNumber ?? "").trim();
      if (!norm) continue;
      let set = orderIdsByNorm.get(norm);
      if (!set) {
        set = new Set();
        orderIdsByNorm.set(norm, set);
      }
      set.add(oid);
    }

    const sharedNorms = new Set<string>();
    for (const [norm, ids] of orderIdsByNorm) {
      if (ids.size > 1) sharedNorms.add(norm);
    }

    for (const t of pageTtns) {
      const oid = this.effectiveOrderIdForTtn(t);
      if (!oid) continue;
      const norm = String(t.documentNumber ?? "").trim();
      if (!sharedNorms.has(norm)) continue;
      const relatedIds = orderIdsByNorm.get(norm);
      if (!relatedIds) continue;
      const current = out.get(oid) ?? { shared: false, relatedOrderIds: [] };
      current.shared = true;
      for (const relatedId of relatedIds) {
        if (relatedId !== oid && !current.relatedOrderIds.includes(relatedId)) {
          current.relatedOrderIds.push(relatedId);
        }
      }
      out.set(oid, current);
    }

    return out;
  }

  private calc(subtotal: number, discount: number, paid: number) {
    const s = this.num(subtotal, 0);
    const d = Math.max(0, this.num(discount, 0));
    const p = Math.max(0, this.num(paid, 0));
    const total = Math.max(0, s - d);
    const debt = Math.max(0, total - p);
    return { subtotal: s, discount: d, total, paid: p, debt };
  }

  async list(q: ListOrdersQueryDto, actor?: AuthUser) {
    const page = Math.max(1, this.num(q?.page, 1));
    const pageSize = Math.min(100, Math.max(1, this.num(q?.pageSize, 50)));
    const skip = (page - 1) * pageSize;

    const idList = q?.ids
      ?.split(",")
      .map((id) => id.trim())
      .filter(Boolean)
      .slice(0, 100);

    let stuckTotalOverride: number | undefined;
    let effectiveIdList = idList;

    if (q?.attention === "stuck" && isOrderAttentionPreset(q.attention) && (!idList || idList.length === 0)) {
      const stuckIds = await this.resolveStuckOrderIds(q, actor);
      if (stuckIds.length === 0) {
        return { items: [], total: 0, page, pageSize };
      }
      if (shouldPrePaginateStuckIds(q)) {
        stuckTotalOverride = stuckIds.length;
        effectiveIdList = stuckIds.slice(skip, skip + pageSize);
        if (effectiveIdList.length === 0) {
          return { items: [], total: stuckTotalOverride, page, pageSize };
        }
      } else {
        effectiveIdList = stuckIds;
      }
    }

    const where: Prisma.OrderWhereInput = {};
    const andWhere: Prisma.OrderWhereInput[] = [];

    if (effectiveIdList && effectiveIdList.length > 0) {
      andWhere.push({ id: { in: effectiveIdList } });
    } else if (q?.attention === "overdue-payments" && isOrderAttentionPreset(q.attention)) {
      andWhere.push(buildOrderOverduePaymentsWhere({}));
    }

    if (q?.companyId) where.companyId = String(q.companyId);
    if (q?.clientId) where.clientId = String(q.clientId);
    if (q?.contactId) where.contactId = String(q.contactId);
    if (q?.partyContactId) {
      const partyId = String(q.partyContactId);
      andWhere.push({ OR: [{ clientId: partyId }, { contactId: partyId }] });
    }
    if (q?.board === true && q?.financialBoard !== true) {
      // Phase 3: board shows "active" orders by orderStage; skip when financial board requested
      const closedStages: OrderStage[] = [
        "COMPLETED",
        "CANCELED",
        "REFUSED",
        "RETURN_IN_PROGRESS",
        "FULLY_RETURNED",
      ];
      where.OR = [
        { orderStage: { notIn: closedStages } },
        { orderStage: null },
      ];
    } else if (q?.status) {
      // Phase 7: map legacy status filter to orderStage so UI/API still works
      const stage = legacyStatusToOrderStage(q.status as OrderStatus);
      where.orderStage = stage;
    }
    if (q?.orderStages) {
      const stages = q.orderStages
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean) as OrderStage[];
      if (stages.length > 0) {
        const legacyStatuses = legacyStatusesForOrderStages(stages);
        andWhere.push({
          OR: [
            { orderStage: { in: stages } },
            ...(legacyStatuses.length > 0
              ? [{ orderStage: null, status: { in: legacyStatuses } }]
              : []),
          ],
        });
      }
    } else if (q?.orderStage) {
      where.orderStage = q.orderStage as OrderStage;
    }
    if (q?.financialStatus) {
      andWhere.push(financialStatusListWhere(q.financialStatus as OrderFinancialStatus));
    }
    if (q?.overdue === true) andWhere.push(financialOverdueWhere());
    if (q?.dueSoon === true) andWhere.push(financialDueSoonWhere());
    if (
      q?.financialBoard === true &&
      !q?.financialStatus &&
      q?.overdue !== true &&
      q?.dueSoon !== true
    ) {
      andWhere.push(financialBoardDefaultWhere());
    }
    if (q?.hasDebt === true) andWhere.push({ debtAmount: { gt: 0 } });
    if (q?.hasDueDate === true) andWhere.push({ paymentDueDate: { not: null } });
    if (q?.ownerId) where.ownerId = String(q.ownerId);
    if (q?.warehouseIds) {
      const warehouseIds = q.warehouseIds
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (warehouseIds.length > 0) {
        where.warehouseId = { in: warehouseIds };
      }
    }
    if (actor?.role === UserRole.MANAGER) {
      andWhere.push(this.managerOrderVisibilityWhere(actor.id));
    }
    if (q?.paymentType) where.paymentType = q.paymentType;
    if (q?.parentOrderId) where.parentOrderId = String(q.parentOrderId);
    if (q?.hasTtn === true) {
      andWhere.push({
        OR: [{ ttns: { some: {} } }, { shipments: { some: { ttns: { some: {} } } } }],
      });
    }
    if (q?.hasTtn === false) {
      andWhere.push({
        AND: [{ ttns: { none: {} } }, { shipments: { none: { ttns: { some: {} } } } }],
      });
    }

    if (q?.amountFrom != null || q?.amountTo != null) {
      const totalAmount: Prisma.FloatFilter = {};
      if (q?.amountFrom != null && Number.isFinite(Number(q.amountFrom))) {
        totalAmount.gte = Number(q.amountFrom);
      }
      if (q?.amountTo != null && Number.isFinite(Number(q.amountTo))) {
        totalAmount.lte = Number(q.amountTo);
      }
      if (totalAmount.gte != null || totalAmount.lte != null) {
        andWhere.push({ totalAmount });
      }
    }

    if (q?.paymentStatus) {
      switch (q.paymentStatus) {
        case OrderPaymentStatus.UNPAID:
          andWhere.push({ paidAmount: { lte: 0 } });
          break;
        case OrderPaymentStatus.PARTIALLY_PAID:
          andWhere.push({ paidAmount: { gt: 0 }, debtAmount: { gt: 0 } });
          break;
        case OrderPaymentStatus.PAID:
          andWhere.push({
            paidAmount: { gt: 0 },
            debtAmount: { lte: 0 },
            creditAmount: { lte: 0 },
          });
          break;
        case OrderPaymentStatus.OVERPAID:
          andWhere.push({ creditAmount: { gt: 0 } });
          break;
        default:
          break;
      }
    }

    const search = q?.q?.trim();
    if (search) {
      const phoneDigits = documentDigitSearch(search);
      const ttnDigits = phoneDigits;
      andWhere.push({
        OR: [
          { orderNumber: { contains: search, mode: "insensitive" } },
          { invoiceNumber: { contains: search, mode: "insensitive" } },
          { waybillNumber: { contains: search, mode: "insensitive" } },
          {
            company: {
              is: { name: { contains: search, mode: "insensitive" } },
            },
          },
          {
            client: {
              is: {
                OR: [
                  { firstName: { contains: search, mode: "insensitive" } },
                  { lastName: { contains: search, mode: "insensitive" } },
                  {
                    AND: search.includes(" ")
                      ? search
                          .split(/\s+/)
                          .filter(Boolean)
                          .slice(0, 2)
                          .map((part) => ({
                            OR: [
                              { firstName: { contains: part, mode: "insensitive" } },
                              { lastName: { contains: part, mode: "insensitive" } },
                            ],
                          }))
                      : [],
                  },
                  { phone: { contains: search, mode: "insensitive" } },
                  ...(phoneDigits.length >= 5
                    ? [{ phoneNormalized: { contains: phoneDigits } }]
                    : []),
                ],
              },
            },
          },
          // TTN: legacy direct attachment to order + current via shipment
          {
            ttns: {
              some: { documentNumber: { contains: search, mode: "insensitive" } },
            },
          },
          {
            shipments: {
              some: {
                ttns: {
                  some: { documentNumber: { contains: search, mode: "insensitive" } },
                },
              },
            },
          },
          // TTN numbers are usually entered with spaces / dashes — match by digits only.
          ...(ttnDigits.length >= 5
            ? [
                {
                  ttns: {
                    some: { documentNumber: { contains: ttnDigits } },
                  },
                },
                {
                  shipments: {
                    some: {
                      ttns: {
                        some: { documentNumber: { contains: ttnDigits } },
                      },
                    },
                  },
                },
              ]
            : []),
          // Product search: name, snapshot, article (SKU) and 1C code.
          {
            items: {
              some: orderItemProductSearchFilter(search),
            },
          },
        ],
      });
    }

    if (q?.cf && this.customFields) {
      const customIds = await this.customFields.matchingEntityIds(CustomFieldEntityType.ORDER, q.cf);
      if (customIds) andWhere.push({ id: { in: customIds } });
    }

    if (q?.dateFrom || q?.dateTo) {
      const createdAt = kyivInstantRangeFromQuery(q.dateFrom, q.dateTo);
      if (createdAt.gte || createdAt.lte) {
        andWhere.push({ createdAt });
      }
    }

    if (andWhere.length > 0) {
      where.AND = andWhere;
    }

    const sortBy = q?.sortBy ?? "createdAt";
    const sortDir: Prisma.SortOrder = q?.sortDir === "asc" ? "asc" : "desc";

    const withRelations = q?.withCompanyClient === true;
    const include = {
      items: {
        include: {
          serials: {
            select: { id: true, serial: true },
            orderBy: { createdAt: "asc" as const },
          },
        },
      },
      warehouse: { select: { id: true, name: true } },
      _count: { select: { ttns: true, shipments: true } },
      ...(withRelations
        ? {
            company: true as const,
            client: {
              select: { id: true, firstName: true, lastName: true, externalCode: true },
            },
            contact: {
              select: { id: true, firstName: true, lastName: true, externalCode: true },
            },
          }
        : {}),
    };

    const [fetchedItems, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        orderBy: { [sortBy]: sortDir },
        skip: stuckTotalOverride != null ? 0 : skip,
        take: pageSize,
        include,
      }),
      stuckTotalOverride != null
        ? Promise.resolve(stuckTotalOverride)
        : this.prisma.order.count({ where }),
    ]);

    const items =
      stuckTotalOverride != null && effectiveIdList
        ? effectiveIdList
            .map((id) => fetchedItems.find((row) => row.id === id))
            .filter((row): row is (typeof fetchedItems)[number] => Boolean(row))
        : fetchedItems;

    const ownerIds = Array.from(new Set(items.map((o) => o.ownerId).filter(Boolean)));
    const owners =
      ownerIds.length > 0
        ? await this.prisma.user.findMany({
            where: { id: { in: ownerIds } },
            select: { id: true, fullName: true, email: true },
          })
        : [];
    const ownerById = new Map(owners.map((o) => [o.id, o]));

    const productIds = Array.from(
      new Set(
        items.flatMap((order) =>
          order.items.map((item) => item.productId).filter((id): id is string => Boolean(id)),
        ),
      ),
    );
    const products =
      productIds.length > 0
        ? await this.prisma.product.findMany({
            where: { id: { in: productIds } },
            select: { id: true, sku: true, name: true },
          })
        : [];
    const productById = new Map(products.map((product) => [product.id, product]));

    const pageOrderIds = items.map((o) => o.id);
    const ttnSharedMeta = await this.computeTtnSharedAcrossOrdersMeta(pageOrderIds);
    const relatedOrderIds = Array.from(
      new Set(
        pageOrderIds.flatMap((id) => ttnSharedMeta.get(id)?.relatedOrderIds ?? []),
      ),
    );
    const relatedOrders =
      relatedOrderIds.length > 0
        ? await this.prisma.order.findMany({
            where: { id: { in: relatedOrderIds } },
            select: { id: true, orderNumber: true },
          })
        : [];
    const relatedOrderById = new Map(relatedOrders.map((o) => [o.id, o.orderNumber]));
    const stockReadinessByOrderId = await this.buildStockReadinessByOrderId(items);

    return {
      items: items.map((o) => {
        const paidAmount = o.paidAmount ?? 0;
        const totalAmount = o.totalAmount ?? 0;
        const owner = ownerById.get(o.ownerId);
        const base = {
          id: o.id,
          orderNumber: o.orderNumber,
          orderSource: o.orderSource,
          parentOrderId: o.parentOrderId ?? null,
          companyId: o.companyId,
          clientId: o.clientId,
          ownerId: o.ownerId,
          owner: owner
            ? {
                id: owner.id,
                fullName: owner.fullName,
                email: owner.email,
              }
            : null,
          status: o.status,
          orderStage: o.orderStage ?? null,
          deliveryStatus: o.deliveryStatus ?? null,
          financialStatus: computeFinancialStatusFromOrder({
            paymentType: o.paymentType,
            paidAmount: o.paidAmount ?? 0,
            totalAmount: o.totalAmount ?? 0,
            debtAmount: o.debtAmount ?? 0,
            paymentDueDate: o.paymentDueDate,
            orderStage: o.orderStage,
          }),
          paymentDueDate: o.paymentDueDate ?? null,
          totalAmount: o.totalAmount,
          returnAdjustmentAmount: o.returnAdjustmentAmount ?? null,
          paidAmount: o.paidAmount,
          debtAmount: o.debtAmount,
          creditAmount: o.creditAmount ?? 0,
          exchangeRate: o.exchangeRate ?? null,
          paymentStatus: computePaymentStatus({
            totalAmount: o.totalAmount,
            paidAmount: o.paidAmount,
            debtAmount: o.debtAmount,
            returnAdjustmentAmount: o.returnAdjustmentAmount,
            fxWriteOffAmount: o.fxWriteOffAmount,
          }),
          isPaid: isPaymentClosed({
            totalAmount: o.totalAmount,
            paidAmount: o.paidAmount,
            debtAmount: o.debtAmount,
            returnAdjustmentAmount: o.returnAdjustmentAmount,
            fxWriteOffAmount: o.fxWriteOffAmount,
          }) && paidAmount > 0,
          currency: o.currency,
          paymentType: o.paymentType,
          paymentMethod: o.paymentMethod ?? null,
          documentsRequested: o.documentsRequested ?? null,
          comment: o.comment ?? null,
          invoiceNumber: o.invoiceNumber ?? null,
          invoiceDate: o.invoiceDate ?? null,
          waybillNumber: o.waybillNumber ?? null,
          waybillDate: o.waybillDate ?? null,
          warehouseId: o.warehouseId ?? null,
          warehouse:
            "warehouse" in o && o.warehouse
              ? { id: o.warehouse.id, name: o.warehouse.name }
              : null,
          deliveryMethod: o.deliveryMethod ?? null,
          hasTtn: (o._count?.ttns ?? 0) > 0,
          ttnSharedAcrossOrders: ttnSharedMeta.get(o.id)?.shared === true,
          ttnSharedWithOrders:
            ttnSharedMeta
              .get(o.id)
              ?.relatedOrderIds.map((relatedId) => ({
                id: relatedId,
                orderNumber: relatedOrderById.get(relatedId) ?? relatedId,
              })) ?? [],
          createdAt: o.createdAt,
          hasPromo: o.items.some(
            (item) => typeof item.promoType === "string" && item.promoType.length > 0,
          ),
          items: o.items.map((item) => ({
            id: item.id,
            productId: item.productId ?? null,
            productNameSnapshot: item.productNameSnapshot ?? null,
            qty: item.qty,
            serials: item.serials.map((s) => ({ id: s.id, serial: s.serial })),
            product: item.productId
              ? (() => {
                  const p = productById.get(item.productId!);
                  return p ? { sku: p.sku, name: p.name } : null;
                })()
              : null,
          })),
          itemsCount: o.items.length,
          stockReadiness: stockReadinessByOrderId.get(o.id) ?? null,
        };
        if (withRelations && "company" in o && "client" in o) {
          return {
            ...base,
            company: o.company ? { id: o.company.id, name: o.company.name } : null,
            client: o.client
              ? {
                  id: o.client.id,
                  firstName: o.client.firstName,
                  lastName: o.client.lastName,
                  externalCode: o.client.externalCode ?? null,
                }
              : null,
            contact:
              "contact" in o && o.contact
                ? {
                    id: o.contact.id,
                    firstName: o.contact.firstName,
                    lastName: o.contact.lastName,
                    externalCode: o.contact.externalCode ?? null,
                  }
                : null,
          };
        }
        return base;
      }),
      total,
      page,
      pageSize,
    };
  }

  private async resolveStuckOrderIds(q: ListOrdersQueryDto, actor: AuthUser | undefined): Promise<string[]> {
    const period = resolveOrderAttentionPeriod(q.attentionPeriod === "week" ? "week" : "month");
    const ownerScope =
      actor?.role === UserRole.MANAGER ? { managerId: actor.id } : {};
    const baseWhere = buildStuckOrdersBaseWhere(period, ownerScope);
    const candidateWhere: Prisma.OrderWhereInput =
      actor?.role === UserRole.MANAGER
        ? { AND: [baseWhere, this.managerOrderVisibilityWhere(actor.id)] }
        : baseWhere;

    const candidates = await this.prisma.order.findMany({
      where: candidateWhere,
      take: STUCK_ORDERS_CANDIDATE_CAP,
      select: {
        id: true,
        updatedAt: true,
        createdAt: true,
        statusHistory: {
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { createdAt: true },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    return filterStuckOrders(candidates, period.to)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((o) => o.id);
  }

  async getById(id: string, actor?: AuthUser) {
    const o = await this.prisma.order.findUnique({
      where: { id },
      include: ORDER_INCLUDE,
    });
    if (!o) throw new NotFoundException("Order not found");
    if (actor) await this.assertOrderAccess(o, actor);
    const ttnSharedMeta = await this.computeTtnSharedAcrossOrdersMeta([id]);
    const relatedOrderIds = ttnSharedMeta.get(id)?.relatedOrderIds ?? [];
    const relatedOrders =
      relatedOrderIds.length > 0
        ? await this.prisma.order.findMany({
            where: { id: { in: relatedOrderIds } },
            select: { id: true, orderNumber: true },
          })
        : [];
    const completionBlockers = await getOrderCompletionBlockers(this.prisma, id, {
      paymentType: o.paymentType,
      paidAmount: o.paidAmount,
      totalAmount: o.totalAmount,
      subtotalAmount: o.subtotalAmount ?? 0,
      debtAmount: o.debtAmount,
      returnAdjustmentAmount: o.returnAdjustmentAmount,
      fxWriteOffAmount: o.fxWriteOffAmount,
      paymentDueDate: o.paymentDueDate,
    });
    const [payments, openReturnCount] = await Promise.all([
      this.prisma.payment.findMany({
        where: { orderId: id },
        select: { amount: true, currency: true, status: true, sourceType: true },
      }),
      this.prisma.orderReturn.count({ where: { orderId: id, status: { not: "CLOSED" } } }),
    ]);
    const fxVariance = computeFxVarianceSnapshot(
      {
        currency: o.currency,
        exchangeRate: o.exchangeRate,
        totalAmount: o.totalAmount,
        returnAdjustmentAmount: o.returnAdjustmentAmount,
        paidAmount: o.paidAmount,
        debtAmount: o.debtAmount,
        fxWriteOffAmount: o.fxWriteOffAmount,
        orderStage: o.orderStage,
        openReturnCount,
      },
      payments.map((p) => ({
        amount: Number(p.amount),
        currency: p.currency,
        status: p.status,
        sourceType: p.sourceType,
      })),
    );
    return {
      ...this.mapToEntity(o),
      completionBlockers,
      fxVariance,
      isFxVarianceCandidate: fxVariance.isCandidate,
      ttnSharedAcrossOrders: ttnSharedMeta.get(id)?.shared === true,
      ttnSharedWithOrders: relatedOrders,
    };
  }

  async listFulfillmentQueue(actor?: AuthUser, warehouseIds?: string) {
    const result = await this.list(
      {
        orderStages: WAREHOUSE_FULFILLMENT_QUEUE_STAGES.join(","),
        warehouseIds: warehouseIds || undefined,
        page: 1,
        pageSize: 100,
        sortBy: "createdAt",
        sortDir: "asc",
        withCompanyClient: true,
      },
      actor,
    );
    const counts: Record<string, number> = { CONFIRMED: result.total };
    return { items: result.items, total: result.total, counts };
  }

  async create(dto: CreateOrderDto, actor?: AuthUser, tx?: Prisma.TransactionClient) {
    assertWarehouseOrderMutation(actor, "create order");
    // Authenticated CRM orders default to the client's manager, then the current user.
    // Store checkout passes an explicit owner and no actor; that owner is kept.
    const orderSource = dto.orderSource ?? OrderSource.CRM;
    let ownerId = actor?.id ?? dto.ownerId ?? undefined;
    if (actor && orderSource !== OrderSource.STORE) {
      const clientKey = dto.clientId ?? dto.contactId ?? null;
      if (clientKey) {
        const clientOwnerId = await this.contactOwnerId(clientKey, tx ?? this.prisma);
        const resolved = defaultOrderOwnerFromClient({
          actor,
          clientOwnerId,
          currentOwnerId: actor.id,
        });
        if (resolved) ownerId = resolved;
      }
    }
    if (!ownerId) throw new BadRequestException("ownerId is required");
    let currency = "USD";
    const discountAmount = this.num(dto.discountAmount, 0);
    const paidAmount = 0;
    const a = this.calc(0, discountAmount, paidAmount);

    const warehouseId =
      dto.warehouseId ?? (await this.warehousesService.getDefaultWarehouseId());
    let exchangeRate: number | null = null;
    try {
      const rates = await this.settings.getExchangeRates();
      currency = getBaseCurrency(rates);
      exchangeRate = computeOrderExchangeRate(currency, rates);
    } catch (e) {
      this.logger.warn(`getExchangeRates failed at order create, exchangeRate will be null: ${e}`);
    }

    const createCore = async (client: Prisma.TransactionClient) => {
      const rows = await client.$queryRaw<[{ assigned: number }]>`
        UPDATE "OrderNumberSeq" SET "nextValue" = "nextValue" + 1
        RETURNING "nextValue" - 1 AS assigned
      `;
      const row = rows[0];
      if (!row) throw new InternalServerErrorException("OrderNumberSeq not initialized");
      const orderNumber = String(row.assigned);

      const financialStatus = computeFinancialStatusFromOrder({
        totalAmount: a.total,
        paidAmount: a.paid,
        debtAmount: a.debt,
        paymentType: dto.paymentType ?? null,
        orderStage: "NEW",
      });
      return client.order.create({
        data: {
          orderNumber,
          companyId: dto.companyId ?? null,
          clientId: dto.clientId ?? null,
          contactId: dto.contactId ?? null,
          ownerId,
          orderSource,
          currency,
          subtotalAmount: a.subtotal,
          discountAmount: a.discount,
          totalAmount: a.total,
          paidAmount: a.paid,
          debtAmount: a.debt,
          comment: dto.comment ?? null,
          deliveryMethod: dto.deliveryMethod ?? null,
          paymentMethod: dto.paymentMethod ?? null,
          bankAccountId: dto.bankAccountId ?? null,
          warehouseId: warehouseId ?? null,
          documentsRequested: dto.documentsRequested ?? null,
          paymentType: dto.paymentType ?? null,
          deliveryData: (dto.deliveryData ?? undefined) as Prisma.InputJsonValue | undefined,
          orderStage: "NEW",
          deliveryStatus: "NOT_SHIPPED",
          financialStatus,
          exchangeRate,
        },
        include: ORDER_INCLUDE,
      });
    };

    try {
      if (dto.paymentType === "DEFERRED") {
        await this.enforceDeferredRiskGate({
          contactId: dto.clientId ?? null,
          companyId: dto.companyId ?? null,
          totalAmount: a.total,
          requestedById: actor?.id,
        });
      }
      // When a transaction client is provided, run inside the caller's transaction
      // (no nested $transaction) and defer the workflow emit to the caller (post-commit).
      const order = tx
        ? await createCore(tx)
        : await this.prisma.$transaction((client) => createCore(client));

      const mapped = this.mapToEntity(order as unknown as Record<string, unknown>);
      if (dto.paymentType === "DEFERRED" && this.riskPolicy) {
        await this.riskPolicy.linkApprovalToOrder({
          contactId: dto.clientId ?? null,
          companyId: dto.companyId ?? null,
          orderId: order.id,
          totalAmount: a.total,
        });
      }
      if (!tx) {
        this.workflowEmitter.emitRecordCreated(
          CustomFieldEntityType.ORDER,
          order.id,
          mapped as unknown as Record<string, unknown>,
        );
      }
      return mapped;
    } catch (err: unknown) {
      if (tx) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new InternalServerErrorException(`Order create failed: ${msg}`);
    }
  }

  notifyOrderCreated(mapped: { id?: string }): void {
    const id = mapped.id;
    if (!id) return;
    this.workflowEmitter.emitRecordCreated(
      CustomFieldEntityType.ORDER,
      id,
      mapped as unknown as Record<string, unknown>,
    );
  }

  async update(id: string, dto: UpdateOrderDto, actor?: AuthUser) {
    const existing = await this.prisma.order.findUnique({
      where: { id },
      include: {
        company: true,
        client: true,
        contact: true,
        items: {
          include: {
            product: true,
            serials: {
              select: { id: true, serial: true },
              orderBy: { createdAt: "asc" as const },
            },
          },
        },
        ttns: true,
      },
    });
    if (!existing) throw new NotFoundException("Order not found");
    if (actor) await this.assertOrderAccess(existing, actor);
    assertWarehouseOrderUpdate(actor, dto as unknown as Record<string, unknown>);
    const before = this.mapToEntity(existing as unknown as Record<string, unknown>);

    const data: Prisma.OrderUpdateInput = {};
    let autoAssignedOwnerId: string | null = null;

    // relations
    // FK поля в Prisma "checked update" нельзя писать напрямую (companyId/clientId/contactId),
    // поэтому обновляем через relation-операции connect/disconnect.
    if ("companyId" in dto) {
      data.company = dto.companyId ? { connect: { id: dto.companyId } } : { disconnect: true };
    }

    if ("clientId" in dto) {
      data.client = dto.clientId ? { connect: { id: dto.clientId } } : { disconnect: true };
      // Sync contactId to clientId when only client is set, so TtnModal loads shipping profiles for the same contact
      if (dto.clientId && !("contactId" in dto)) {
        data.contact = { connect: { id: dto.clientId } };
      }
    }

    if ("contactId" in dto) {
      data.contact = dto.contactId ? { connect: { id: dto.contactId } } : { disconnect: true };
    }
    if ("ownerId" in dto) {
      const nextOwnerId = dto.ownerId ?? null;
      if (actor?.role === UserRole.MANAGER && nextOwnerId !== actor.id) {
        throw new ForbiddenException("You can only assign order to yourself");
      }
      if (nextOwnerId) {
        data.owner = { connect: { id: nextOwnerId } };
      }
    } else if ("clientId" in dto && dto.clientId && dto.clientId !== existing.clientId) {
      const clientOwnerId = await this.contactOwnerId(dto.clientId, this.prisma);
      const resolved = defaultOrderOwnerFromClient({
        actor: actor ?? null,
        clientOwnerId,
        currentOwnerId: existing.ownerId,
      });
      if (resolved && resolved !== existing.ownerId) {
        data.owner = { connect: { id: resolved } };
        autoAssignedOwnerId = resolved;
      }
    }
    if ("bankAccountId" in dto) {
      data.bankAccount = dto.bankAccountId
        ? { connect: { id: dto.bankAccountId } }
        : { disconnect: true };
    }
    if ("warehouseId" in dto) {
      data.warehouse = dto.warehouseId
        ? { connect: { id: dto.warehouseId } }
        : { disconnect: true };
    }

    // misc
    if ("comment" in dto) data.comment = dto.comment ? String(dto.comment) : null;

    // ✅ delivery/payment (was missing -> UI looked like it "reverts")
    if ("deliveryMethod" in dto)
      data.deliveryMethod = (dto.deliveryMethod as DeliveryMethod) ?? null;
    if ("paymentMethod" in dto) data.paymentMethod = (dto.paymentMethod as PaymentMethod) ?? null;
    if ("documentsRequested" in dto) data.documentsRequested = dto.documentsRequested ?? null;
    if ("paymentType" in dto) data.paymentType = (dto.paymentType as PaymentType) ?? null;
    if ("deliveryData" in dto)
      data.deliveryData = (dto.deliveryData ?? undefined) as Prisma.InputJsonValue | undefined;

    if ("paymentDueDate" in dto) {
      const raw = dto.paymentDueDate;
      if (raw === null || raw === "" || raw === undefined) {
        data.paymentDueDate = null;
      } else {
        const parsed = new Date(raw as string);
        data.paymentDueDate = Number.isNaN(parsed.getTime()) ? null : parsed;
      }
    }

    // amounts
    const nextDiscount =
      "discountAmount" in dto ? this.num(dto.discountAmount, 0) : existing.discountAmount;
    const nextPaid = "paidAmount" in dto ? this.num(dto.paidAmount, 0) : existing.paidAmount;
    const a = this.calc(existing.subtotalAmount, nextDiscount, nextPaid);

    if ("paidAmount" in dto && Math.abs(a.paid - this.num(existing.paidAmount, 0)) > 0.005) {
      const paymentsCount = await this.prisma.payment.count({
        where: { orderId: id, status: "COMPLETED" },
      });
      if (paymentsCount > 0) {
        throw new BadRequestException(
          "Сплачену суму рахують платежі замовлення. Змініть платежі, а не поле «Сплачено».",
        );
      }
    }

    if ("discountAmount" in dto) data.discountAmount = a.discount;
    if ("paidAmount" in dto) data.paidAmount = a.paid;

    // keep totals consistent and sync financialStatus when amounts or payment context change
    const amountsChanged = "discountAmount" in dto || "paidAmount" in dto;
    if (amountsChanged || "paymentDueDate" in dto || "paymentType" in dto) {
      const nextDue =
        "paymentDueDate" in dto ? ((data.paymentDueDate as Date | null) ?? null) : existing.paymentDueDate;
      const nextType =
        ("paymentType" in dto ? data.paymentType : existing.paymentType) as PaymentType | null;
      const finance = computeOrderDebtAndCredit({
        totalAmount: amountsChanged ? a.total : existing.totalAmount,
        returnAdjustmentAmount: existing.returnAdjustmentAmount,
        paidAmount: a.paid,
        fxWriteOffAmount: existing.fxWriteOffAmount,
        orderStage: existing.orderStage,
      });
      if (amountsChanged) {
        data.totalAmount = a.total;
        data.debtAmount = finance.debtAmount;
        data.creditAmount = finance.creditAmount;
      }
      data.financialStatus = computeFinancialStatusFromOrder({
        paymentType: nextType ?? undefined,
        totalAmount: finance.effectiveTotal,
        paidAmount: a.paid,
        debtAmount: amountsChanged ? finance.debtAmount : existing.debtAmount,
        paymentDueDate: nextDue,
        orderStage: existing.orderStage ?? undefined,
      });
    }

    const nextPaymentType =
      ("paymentType" in dto ? (data.paymentType as PaymentType | null) : existing.paymentType) ?? null;
    const nextTotal = "discountAmount" in dto || "paidAmount" in dto ? a.total : existing.totalAmount;
    if (nextPaymentType === "DEFERRED") {
      await this.enforceDeferredRiskGate({
        contactId: existing.clientId,
        companyId: existing.companyId,
        orderId: id,
        totalAmount: nextTotal,
        requestedById: actor?.id,
      });
    }

    const updated = await this.prisma.order.update({
      where: { id },
      data,
      include: ORDER_INCLUDE,
    });
    await this.materialReservations.syncActiveReservationsForOrder(id);
    const next = this.mapToEntity(updated as unknown as Record<string, unknown>);
    const keys = Object.keys(dto);
    const b = before as unknown as Record<string, unknown>;
    const n = next as unknown as Record<string, unknown>;
    const changes: Record<string, { previous?: unknown; current?: unknown }> = {};
    for (const k of keys) {
      if (b[k] !== n[k]) changes[k] = { previous: b[k], current: n[k] };
    }
    if (autoAssignedOwnerId && b.ownerId !== n.ownerId) {
      changes.ownerId = { previous: b.ownerId, current: n.ownerId };
    }
    this.workflowEmitter.emitRecordUpdated(
      CustomFieldEntityType.ORDER,
      id,
      n,
      Object.keys(changes).length ? changes : undefined,
    );

    const notifiedOwnerId =
      "ownerId" in dto && dto.ownerId ? dto.ownerId : autoAssignedOwnerId;
    if (
      notifiedOwnerId &&
      notifiedOwnerId !== existing.ownerId &&
      notifiedOwnerId !== actor?.id
    ) {
      void this.saleAssignedNotifier.notifyIfNeeded({
        orderId: id,
        newOwnerId: notifiedOwnerId,
        actorId: actor?.id,
      });
    }

    return next;
  }

  async addItem(
    orderId: string,
    dto: AddOrderItemDto,
    actor?: AuthUser,
    tx?: Prisma.TransactionClient,
  ) {
    assertWarehouseOrderMutation(actor, "add order item");
    const db = tx ?? this.prisma;
    const order = await db.order.findUnique({
      where: { id: orderId },
      select: { id: true, ownerId: true, currency: true },
    });
    if (!order) throw new NotFoundException("Order not found");
    if (actor) await this.assertOrderAccess(order, actor);

    const discountCfg = await this.settings.getOrderLineDiscounts();
    const catalog = discountCfg.catalog;
    const productId = dto.productId;
    const qty = Math.max(1, Math.trunc(dto.qty));
    const price = dto.price;
    let promoType: OrderPromoType | null;
    try {
      promoType = dto.promoType !== undefined ? parsePromoType(dto.promoType, catalog) : null;
    } catch (e) {
      throw new BadRequestException(e instanceof Error ? e.message : "Invalid promoType");
    }
    // Percent and promo are mutually exclusive; promo wins when both are present.
    const discountPercent = promoType
      ? 0
      : Math.max(0, Math.trunc(dto.discountPercent ?? 0));
    if (!promoType) this.assertAllowedDiscountPercent(discountPercent, discountCfg.percents);
    this.assertAllowedPromo(promoType, discountCfg.promos);

    const existing = await db.orderItem.findUnique({
      where: { orderId_productId: { orderId, productId } },
    });

    const priceGroupedLine = (lineQty: number, linePromo: string) => {
      const def = findPromoDefinition(linePromo, catalog);
      return this.resolveItemPricing({
        qty: lineQty,
        price,
        discountPercent: 0,
        promoType: linePromo,
        eligibilityQty: Math.max(lineQty, def?.minQty ?? lineQty),
        catalog,
      });
    };

    if (existing) {
      const nextQty = existing.qty + qty;
      let nextPromo: OrderPromoType | null;
      try {
        nextPromo =
          dto.promoType !== undefined ? promoType : parsePromoType(existing.promoType, catalog);
      } catch (e) {
        if (dto.promoType !== undefined) {
          throw new BadRequestException(e instanceof Error ? e.message : "Invalid promoType");
        }
        nextPromo = null;
      }
      if (dto.discountPercent != null && dto.promoType === undefined) {
        nextPromo = null;
      }
      const nextDiscount = nextPromo
        ? 0
        : dto.discountPercent != null
          ? discountPercent
          : existing.discountPercent;
      if (!nextPromo && dto.discountPercent != null) {
        this.assertAllowedDiscountPercent(nextDiscount, discountCfg.percents);
      }
      if (dto.promoType !== undefined) this.assertAllowedPromo(nextPromo, discountCfg.promos);

      const nextDef = nextPromo ? findPromoDefinition(nextPromo, catalog) : null;
      const pricing =
        nextPromo && nextDef?.kind === "pay_ratio"
          ? priceGroupedLine(nextQty, nextPromo)
          : this.resolveItemPricing({
              qty: nextQty,
              price,
              discountPercent: nextDiscount,
              promoType: nextPromo,
              catalog,
            });
      await db.orderItem.update({
        where: { id: existing.id },
        data: {
          qty: nextQty,
          price,
          discountPercent: pricing.discountPercent,
          promoType: pricing.promoType,
          lineTotal: pricing.lineTotal,
        },
      });
    } else {
      const requestedDef = promoType ? findPromoDefinition(promoType, catalog) : null;
      const pricing =
        promoType && requestedDef?.kind === "pay_ratio"
          ? priceGroupedLine(qty, promoType)
          : this.resolveItemPricing({
              qty,
              price,
              discountPercent,
              promoType,
              catalog,
            });
      await db.orderItem.create({
        data: {
          orderId,
          productId,
          qty,
          price,
          discountPercent: pricing.discountPercent,
          promoType: pricing.promoType,
          lineTotal: pricing.lineTotal,
        },
      });
    }

    const requestedDef = promoType ? findPromoDefinition(promoType, catalog) : null;
    if (promoType && requestedDef?.kind === "pay_ratio") {
      await this.syncGroupedPricePromo(orderId, price, "apply", promoType, catalog, db);
    } else {
      await this.syncGroupedPricePromo(orderId, price, "refresh", null, catalog, db);
    }

    await this.materialReservations.syncActiveReservationsForOrder(orderId, tx);
    return this.recalcAndReturn(orderId, tx);
  }

  /**
   * Adds a non-product ("service") line to an order, used when a deal amount comes
   * from a source without a catalog product (e.g. lead convert with a manual sum).
   * Mirrors the Bitrix null-productId line pattern.
   */
  async addManualLine(
    orderId: string,
    dto: { name: string; qty: number; price: number },
    actor?: AuthUser,
    tx?: Prisma.TransactionClient,
  ) {
    assertWarehouseOrderMutation(actor, "add order item");
    const db = tx ?? this.prisma;
    const order = await db.order.findUnique({
      where: { id: orderId },
      select: { id: true, ownerId: true },
    });
    if (!order) throw new NotFoundException("Order not found");
    if (actor) await this.assertOrderAccess(order, actor);

    const qty = Math.max(1, Math.trunc(dto.qty));
    const price = dto.price;
    await db.orderItem.create({
      data: {
        orderId,
        productId: null,
        productNameSnapshot: dto.name,
        qty,
        price,
        discountPercent: 0,
        promoType: null,
        lineTotal: this.resolveItemPricing({
          qty,
          price,
          discountPercent: 0,
          promoType: null,
        }).lineTotal,
      },
    });

    return this.recalcAndReturn(orderId, tx);
  }

  async updateItem(
    orderId: string,
    itemId: string,
    dto: { qty?: number; price?: number; discountPercent?: number; promoType?: string | null },
    actor?: AuthUser,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, ownerId: true, orderStage: true, totalAmount: true },
    });
    if (!order) throw new NotFoundException("Order not found");
    if (actor) await this.assertOrderAccess(order, actor);
    assertWarehouseOrderItemQtyUpdate(actor, order.orderStage, dto);

    const item = await this.prisma.orderItem.findFirst({
      where: { id: itemId, orderId },
    });
    if (!item) throw new NotFoundException("Order item not found");

    const prevQty = item.qty;
    const prevTotalAmount = order.totalAmount ?? 0;
    const prevPrice = item.price;
    const nextQty = dto.qty != null ? Math.max(1, Math.trunc(dto.qty)) : item.qty;
    const nextPrice = dto.price != null ? dto.price : item.price;
    if (dto.qty != null && nextQty < item.qty) {
      const serialsOn = (await this.settings.getOrderSerialNumbers()).enabled;
      if (serialsOn) {
        const serialCount = await this.prisma.orderItemSerial.count({
          where: { orderItemId: itemId },
        });
        const gap = serialQtyGapMessage(nextQty, serialCount);
        if (gap) throw new BadRequestException(gap);
      }
    }

    const discountCfg = await this.settings.getOrderLineDiscounts();
    const catalog = discountCfg.catalog;

    let nextPromo: OrderPromoType | null;
    try {
      if (dto.promoType !== undefined) {
        nextPromo = parsePromoType(dto.promoType, catalog);
      } else {
        try {
          nextPromo = parsePromoType(item.promoType, catalog);
        } catch {
          nextPromo = null;
        }
      }
    } catch (e) {
      throw new BadRequestException(e instanceof Error ? e.message : "Invalid promoType");
    }
    // Selecting a percent discount clears promo unless promo is also explicitly set.
    if (dto.discountPercent != null && dto.promoType === undefined) {
      nextPromo = null;
    }
    // Selecting a promo clears percent.
    const nextDiscount = nextPromo
      ? 0
      : dto.discountPercent != null
        ? Math.max(0, Math.trunc(dto.discountPercent))
        : item.discountPercent;
    if (!nextPromo && dto.discountPercent != null) {
      this.assertAllowedDiscountPercent(nextDiscount, discountCfg.percents);
    }
    if (dto.promoType !== undefined) this.assertAllowedPromo(nextPromo, discountCfg.promos);

    let prevPromo: OrderPromoType | null = null;
    try {
      prevPromo = parsePromoType(item.promoType, catalog);
    } catch {
      prevPromo = null;
    }
    const nextDef = nextPromo ? findPromoDefinition(nextPromo, catalog) : null;
    const prevDef = prevPromo ? findPromoDefinition(prevPromo, catalog) : null;
    const applyingGrouped = nextDef?.kind === "pay_ratio" && !!nextPromo;
    const clearingGrouped = prevDef?.kind === "pay_ratio" && !!prevPromo && nextPromo !== prevPromo;

    // Write the line first (qty/price), then sync same-price promo group.
    const provisional = applyingGrouped
      ? this.resolveItemPricing({
          qty: nextQty,
          price: nextPrice,
          discountPercent: 0,
          promoType: nextPromo,
          eligibilityQty: Math.max(nextQty, nextDef?.minQty ?? nextQty),
          catalog,
        })
      : this.resolveItemPricing({
          qty: nextQty,
          price: nextPrice,
          discountPercent: nextDiscount,
          promoType: nextDef?.kind === "pay_ratio" ? null : nextPromo,
          dropInapplicable: true,
          catalog,
        });

    await this.prisma.orderItem.update({
      where: { id: itemId },
      data: {
        qty: nextQty,
        price: nextPrice,
        discountPercent: provisional.discountPercent,
        promoType: applyingGrouped ? nextPromo : provisional.promoType,
        lineTotal: provisional.lineTotal,
      },
    });

    if (applyingGrouped && nextPromo) {
      if (clearingGrouped && prevPromo && prevPromo !== nextPromo) {
        await this.syncGroupedPricePromo(orderId, prevPrice, "clear", prevPromo, catalog);
      }
      await this.syncGroupedPricePromo(orderId, nextPrice, "apply", nextPromo, catalog);
    } else if (clearingGrouped && prevPromo) {
      await this.syncGroupedPricePromo(orderId, prevPrice, "clear", prevPromo, catalog);
      if (!pricesMatch(prevPrice, nextPrice)) {
        await this.syncGroupedPricePromo(orderId, nextPrice, "refresh", null, catalog);
      }
      if (nextPromo !== null || dto.discountPercent != null) {
        const pricing = this.resolveItemPricing({
          qty: nextQty,
          price: nextPrice,
          discountPercent: nextDiscount,
          promoType: nextPromo,
          catalog,
        });
        await this.prisma.orderItem.update({
          where: { id: itemId },
          data: {
            discountPercent: pricing.discountPercent,
            promoType: pricing.promoType,
            lineTotal: pricing.lineTotal,
          },
        });
      }
    } else {
      await this.syncGroupedPricePromo(orderId, prevPrice, "refresh", null, catalog);
      if (!pricesMatch(prevPrice, nextPrice)) {
        await this.syncGroupedPricePromo(orderId, nextPrice, "refresh", null, catalog);
      }
    }

    await this.materialReservations.syncActiveReservationsForOrder(orderId);
    const updated = await this.recalcAndReturn(orderId);

    void this.warehouseNotifier.notifyQtyChanged({
      orderId,
      itemId,
      prevQty,
      nextQty,
      prevTotalAmount,
      nextTotalAmount: Number(updated.totalAmount ?? 0),
      actor,
    });

    return updated;
  }

  async removeItem(orderId: string, itemId: string, actor?: AuthUser) {
    assertWarehouseOrderMutation(actor, "remove order item");
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, ownerId: true },
    });
    if (!order) throw new NotFoundException("Order not found");
    if (actor) await this.assertOrderAccess(order, actor);

    const item = await this.prisma.orderItem.findFirst({
      where: { id: itemId, orderId },
    });
    if (!item) throw new NotFoundException("Order item not found");

    const removedPrice = item.price;
    await this.prisma.orderItem.delete({ where: { id: itemId } });
    const catalog = (await this.settings.getOrderLineDiscounts()).catalog;
    await this.syncGroupedPricePromo(orderId, removedPrice, "refresh", null, catalog);
    await this.materialReservations.syncActiveReservationsForOrder(orderId);
    return this.recalcAndReturn(orderId);
  }

  private async buildStockReadinessByOrderId(
    orders: Array<{
      id: string;
      orderStage: OrderStage | null;
      warehouseId: string | null;
      items: Array<{ productId: string | null; qty: number; qtyShipped: number }>;
    }>,
  ): Promise<Map<string, OrderStockReadiness>> {
    const awaiting = orders.filter((o) => o.orderStage === "AWAITING_STOCK");
    if (awaiting.length === 0) return new Map();

    const productIds = Array.from(
      new Set(
        awaiting.flatMap((o) =>
          o.items.map((item) => item.productId).filter((id): id is string => Boolean(id)),
        ),
      ),
    );
    const products =
      productIds.length > 0
        ? await this.prisma.product.findMany({
            where: { id: { in: productIds } },
            select: { id: true, stock: true },
          })
        : [];
    const productStockById = new Map(products.map((p) => [p.id, p.stock]));

    const warehouseIds = Array.from(
      new Set(awaiting.map((o) => o.warehouseId).filter((id): id is string => Boolean(id))),
    );
    const warehouseRows =
      warehouseIds.length > 0 && productIds.length > 0
        ? await this.prisma.productWarehouseStock.findMany({
            where: {
              warehouseId: { in: warehouseIds },
              productId: { in: productIds },
            },
            select: { warehouseId: true, productId: true, qty: true },
          })
        : [];
    const warehouseStockByKey = new Map(
      warehouseRows.map((r) => [`${r.warehouseId}:${r.productId}`, r.qty]),
    );

    const result = new Map<string, OrderStockReadiness>();
    for (const order of awaiting) {
      const readiness = computeOrderStockReadiness(
        order,
        productStockById,
        warehouseStockByKey,
      );
      if (readiness) result.set(order.id, readiness);
    }
    return result;
  }

  /**
   * Move shortage quantities to a new child order (parentOrderId). Payments stay on the parent (MVP).
   * Without picks: split by DB stock (warehouse row if present, else Product.stock).
   * With picks: split by found quantities during picking; child goes to AWAITING_STOCK.
   */
  async splitByStock(
    orderId: string,
    actor?: AuthUser,
    dto?: { picks?: Array<{ itemId: string; foundQty: number }> },
  ) {
    const parent = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, storeAttribution: true },
    });
    if (!parent) throw new NotFoundException("Order not found");
    if (actor) await this.assertOrderAccess(parent, actor);
    const promoCatalog = (await this.settings.getOrderLineDiscounts()).catalog;

    const picks = dto?.picks;
    const hasPicks = picks != null && picks.length > 0;
    assertWarehouseSplitByStock(actor, parent.orderStage, hasPicks);

    const stage = parent.orderStage ?? "NEW";
    if (SPLIT_BLOCKED_ORDER_STAGES.includes(stage)) {
      throw new BadRequestException("Cannot split order in the current stage");
    }

    if (!parent.items.length) {
      throw new BadRequestException("Order has no lines to split");
    }

    for (const it of parent.items) {
      if (it.qtyShipped > 0) {
        throw new BadRequestException(
          "Cannot split: some lines already have shipped quantity. Split only before partial shipment.",
        );
      }
    }

    type Plan = {
      itemId: string;
      productId: string | null;
      keepQty: number;
      moveQty: number;
      price: number;
      discountPercent: number;
      promoType: string | null;
      snapshot: string | null;
    };

    let plans: Plan[];
    if (hasPicks) {
      const orderItemIds = new Set(parent.items.map((i) => i.id));
      for (const p of picks!) {
        if (!orderItemIds.has(p.itemId)) {
          throw new BadRequestException(`Unknown order item: ${p.itemId}`);
        }
      }
      const foundByItemId = new Map(
        picks!.map((p) => [p.itemId, Math.max(0, Math.trunc(p.foundQty))]),
      );
      plans = [];
      for (const it of parent.items) {
        const rawFound = foundByItemId.get(it.id) ?? it.qty;
        const keepQty = Math.min(it.qty, rawFound);
        const moveQty = it.qty - keepQty;
        if (moveQty > 0 && !it.productId) {
          throw new BadRequestException(
            "Cannot split: lines without a catalog product cannot be moved. Link a product first.",
          );
        }
        plans.push({
          itemId: it.id,
          productId: it.productId,
          keepQty,
          moveQty,
          price: it.price,
          discountPercent: it.discountPercent ?? 0,
          promoType: it.promoType ?? null,
          snapshot: it.productNameSnapshot,
        });
      }
    } else {
      const productIds = parent.items
        .map((i) => i.productId)
        .filter((id): id is string => id != null);

      const products =
        productIds.length > 0
          ? await this.prisma.product.findMany({
              where: { id: { in: productIds } },
              select: { id: true, stock: true },
            })
          : [];
      const productStockById = new Map(products.map((p) => [p.id, p.stock]));

      const warehouseStockByProductId = new Map<string, number>();
      if (parent.warehouseId && productIds.length > 0) {
        const whRows = await this.prisma.productWarehouseStock.findMany({
          where: { warehouseId: parent.warehouseId, productId: { in: productIds } },
        });
        for (const r of whRows) {
          warehouseStockByProductId.set(r.productId, r.qty);
        }
      }

      plans = [];
      for (const it of parent.items) {
        let available = 0;
        if (it.productId) {
          if (parent.warehouseId) {
            if (warehouseStockByProductId.has(it.productId)) {
              available = warehouseStockByProductId.get(it.productId) ?? 0;
            } else {
              available = productStockById.get(it.productId) ?? 0;
            }
          } else {
            available = productStockById.get(it.productId) ?? 0;
          }
        }

        const keepQty = Math.min(it.qty, Math.max(0, available));
        const moveQty = it.qty - keepQty;

        if (moveQty > 0 && !it.productId) {
          throw new BadRequestException(
            "Cannot split: lines without a catalog product cannot be moved. Link a product first.",
          );
        }

        plans.push({
          itemId: it.id,
          productId: it.productId,
          keepQty,
          moveQty,
          price: it.price,
          discountPercent: it.discountPercent ?? 0,
          promoType: it.promoType ?? null,
          snapshot: it.productNameSnapshot,
        });
      }
    }

    const totalMove = plans.reduce((s, p) => s + p.moveQty, 0);
    if (totalMove <= 0) {
      throw new BadRequestException(
        hasPicks
          ? "Nothing to split: all lines were found in full"
          : "Nothing to split: stock covers all lines",
      );
    }

    const totalKeep = plans.reduce((s, p) => s + p.keepQty, 0);
    if (hasPicks && totalKeep <= 0) {
      throw new BadRequestException("Nothing to ship: all lines are missing");
    }

    const childStage: OrderStage = hasPicks ? "AWAITING_STOCK" : "NEW";
    const changedBy = actor?.id ?? "system";
    await this.assertSplitKeepsSerials(plans);

    const childId = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<[{ assigned: number }]>`
        UPDATE "OrderNumberSeq" SET "nextValue" = "nextValue" + 1
        RETURNING "nextValue" - 1 AS assigned
      `;
      const row = rows[0];
      if (!row) throw new InternalServerErrorException("OrderNumberSeq not initialized");
      const orderNumber = String(row.assigned);

      const discountAmount = this.num(parent.discountAmount, 0);
      const paidAmount = 0;
      const a = this.calc(0, discountAmount, paidAmount);
      const financialStatus = computeFinancialStatusFromOrder({
        totalAmount: a.total,
        paidAmount: a.paid,
        debtAmount: a.debt,
        paymentType: parent.paymentType,
        orderStage: childStage,
      });

      const child = await tx.order.create({
        data: {
          orderNumber,
          parentOrderId: parent.id,
          companyId: parent.companyId,
          clientId: parent.clientId,
          contactId: parent.contactId,
          ownerId: parent.ownerId,
          orderSource: parent.orderSource,
          currency: parent.currency,
          subtotalAmount: a.subtotal,
          discountAmount: a.discount,
          totalAmount: a.total,
          paidAmount: a.paid,
          debtAmount: a.debt,
          comment: hasPicks
            ? `Недостача при збірці з №${parent.orderNumber}`
            : `Частина замовлення з №${parent.orderNumber}`,
          deliveryMethod: parent.deliveryMethod,
          paymentMethod: parent.paymentMethod,
          bankAccountId: parent.bankAccountId,
          warehouseId: parent.warehouseId,
          documentsRequested: parent.documentsRequested,
          paymentType: parent.paymentType,
          paymentDueDate: parent.paymentDueDate,
          exchangeRate: parent.exchangeRate,
          orderStage: childStage,
          deliveryStatus: "NOT_SHIPPED",
          financialStatus,
          returnAdjustmentAmount: 0,
        },
      });

      const visit = parent.storeAttribution;
      if (visit) {
        await tx.orderAttribution.create({
          data: {
            orderId: child.id,
            fbp: visit.fbp,
            fbc: visit.fbc,
            fbclid: visit.fbclid,
            gclid: visit.gclid,
            ttclid: visit.ttclid,
            utmSource: visit.utmSource,
            utmMedium: visit.utmMedium,
            utmCampaign: visit.utmCampaign,
            utmContent: visit.utmContent,
            utmTerm: visit.utmTerm,
            referrer: visit.referrer,
            pageUrl: visit.pageUrl,
            firstTouch: visit.firstTouch === null ? Prisma.JsonNull : (visit.firstTouch as Prisma.InputJsonValue),
            latestTouch: visit.latestTouch === null ? Prisma.JsonNull : (visit.latestTouch as Prisma.InputJsonValue),
            platform: visit.platform,
            campaignExternalId: visit.campaignExternalId,
            adSetExternalId: visit.adSetExternalId,
            adExternalId: visit.adExternalId,
            campaignName: visit.campaignName,
            adSetName: visit.adSetName,
            adName: visit.adName,
            displayName: visit.displayName,
            countsTowardAds: visit.countsTowardAds,
            resolvedFrom: visit.resolvedFrom,
          },
        });
      }

      for (const p of plans) {
        if (p.moveQty <= 0) continue;

        const existingChildLine = await tx.orderItem.findUnique({
          where: {
            orderId_productId: { orderId: child.id, productId: p.productId! },
          },
        });
        if (existingChildLine) {
          const nq = existingChildLine.qty + p.moveQty;
          const disc = existingChildLine.discountPercent ?? p.discountPercent;
          let promo: OrderPromoType | null = null;
          try {
            promo = parsePromoType(existingChildLine.promoType ?? p.promoType, promoCatalog);
          } catch {
            promo = null;
          }
          const pricing = computeLinePricing(nq, existingChildLine.price, disc, promo, {
            dropInapplicable: true,
            catalog: promoCatalog,
          });
          await tx.orderItem.update({
            where: { id: existingChildLine.id },
            data: {
              qty: nq,
              discountPercent: pricing.discountPercent,
              promoType: pricing.promoType,
              lineTotal: pricing.lineTotal,
            },
          });
        } else {
          let promo: OrderPromoType | null = null;
          try {
            promo = parsePromoType(p.promoType, promoCatalog);
          } catch {
            promo = null;
          }
          const pricing = computeLinePricing(p.moveQty, p.price, p.discountPercent, promo, {
            dropInapplicable: true,
            catalog: promoCatalog,
          });
          await tx.orderItem.create({
            data: {
              orderId: child.id,
              productId: p.productId!,
              productNameSnapshot: p.snapshot,
              qty: p.moveQty,
              price: p.price,
              discountPercent: pricing.discountPercent,
              promoType: pricing.promoType,
              lineTotal: pricing.lineTotal,
            },
          });
        }

        if (p.keepQty <= 0) {
          await tx.orderItem.delete({ where: { id: p.itemId } });
        } else {
          let promo: OrderPromoType | null = null;
          try {
            promo = parsePromoType(p.promoType, promoCatalog);
          } catch {
            promo = null;
          }
          const pricing = computeLinePricing(p.keepQty, p.price, p.discountPercent, promo, {
            dropInapplicable: true,
            catalog: promoCatalog,
          });
          await tx.orderItem.update({
            where: { id: p.itemId },
            data: {
              qty: p.keepQty,
              discountPercent: pricing.discountPercent,
              promoType: pricing.promoType,
              lineTotal: pricing.lineTotal,
            },
          });
        }
      }

      const activityTitle = hasPicks ? "Розділення при збірці" : "Розділення по залишках";
      const parentBody = hasPicks
        ? `Створено дочірнє замовлення №${orderNumber} (недостача при збірці → Очікує на склад). Оплати залишились на цьому замовленні.`
        : `Створено дочірнє замовлення №${orderNumber} (нестача на складі). Оплати залишились на цьому замовленні.`;
      const childBody = hasPicks
        ? `Виділено з батьківського замовлення №${parent.orderNumber} після збірки.`
        : `Виділено з батьківського замовлення №${parent.orderNumber}.`;

      await tx.activity.create({
        data: {
          type: ActivityType.COMMENT,
          title: activityTitle,
          body: parentBody,
          createdBy: changedBy,
          orderId: parent.id,
        },
      });
      await tx.activity.create({
        data: {
          type: ActivityType.COMMENT,
          title: activityTitle,
          body: childBody,
          createdBy: changedBy,
          orderId: child.id,
        },
      });

      return child.id;
    });

    await this.recalcAndReturn(orderId);
    await this.recalcAndReturn(childId);
    await this.materialReservations.syncActiveReservationsForOrder(orderId);
    await this.materialReservations.syncActiveReservationsForOrder(childId);

    const [parentEntity, childEntity] = await Promise.all([
      this.getById(orderId, actor),
      this.getById(childId, actor),
    ]);

    void this.warehouseNotifier.notifySplit({
      parentOrderId: orderId,
      childOrderId: childId,
      childOrderNumber: String(childEntity.orderNumber),
      actor,
    });

    return { parent: parentEntity, child: childEntity };
  }

  /** Only ADMIN can delete orders. */
  async remove(id: string, actor?: AuthUser) {
    if (!actor || actor.role !== UserRole.ADMIN) {
      throw new ForbiddenException("Only ADMIN can delete orders");
    }
    const order = await this.prisma.order.findUnique({
      where: { id },
      select: { id: true, ownerId: true },
    });
    if (!order) throw new NotFoundException("Order not found");
    await this.prisma.materialReservation.updateMany({
      where: { orderId: id, status: ReservationStatus.ACTIVE },
      data: { status: ReservationStatus.RELEASED },
    });
    await this.prisma.order.delete({ where: { id } });
    return { ok: true };
  }

  /**
   * Quote rate is replaced with the current CRM rate when the order is confirmed
   * from NEW, awaiting payment, or awaiting stock. Later returns to CONFIRMED
   * (for example from READY_TO_SHIP) keep the rate locked at confirmation.
   */
  private async freshExchangeRateOnConfirm(
    orderId: string,
    fromStage: OrderStage | null,
    toStage: OrderStage,
    currency: string,
    currentRate: number | null,
  ): Promise<number | undefined> {
    if (!shouldRefreshExchangeRateOnStageChange(fromStage, toStage)) return undefined;
    try {
      const rates = await this.settings.getExchangeRates();
      const next = nextExchangeRateIfChanged(
        currentRate,
        computeOrderExchangeRate(currency, rates),
      );
      if (next != null) {
        this.logger.log(
          `Order ${orderId}: exchange rate ${currentRate ?? "null"} → ${next} on confirm from ${fromStage ?? "NEW"}`,
        );
      }
      return next;
    } catch (e) {
      this.logger.warn(
        `getExchangeRates failed while confirming order ${orderId}, exchangeRate left unchanged: ${e}`,
      );
      return undefined;
    }
  }

  /**
   * Phase 2: Single entry point for changing order stage. Validates transitions and business rules,
   * updates orderStage, deliveryStatus, financialStatus, and legacy status; writes history.
   */
  async setOrderStage(
    id: string,
    toStage: OrderStage,
    actor: AuthUser | undefined,
    reason?: string | null,
  ) {
    const changedBy = actor?.id ?? "system";
    const current = await this.prisma.order.findUnique({
      where: { id },
      select: {
        id: true,
        ownerId: true,
        warehouseId: true,
        warehouse: { select: { responsibleUserId: true } },
        contactId: true,
        contact: { select: { externalCode: true, ownerId: true } },
        orderStage: true,
        status: true,
        paymentType: true,
        paidAmount: true,
        totalAmount: true,
        subtotalAmount: true,
        debtAmount: true,
        returnAdjustmentAmount: true,
        fxWriteOffAmount: true,
        paymentDueDate: true,
        financialStatus: true,
        currency: true,
        exchangeRate: true,
        deliveryMethod: true,
        deliveryData: true,
        ttns: { take: 1, select: { id: true } },
        shipments: {
          where: { ttns: { some: {} } },
          take: 1,
          select: { id: true },
        },
      },
    });
    if (!current) throw new NotFoundException("Order not found");
    if (actor) await this.assertOrderAccess(current, actor);
    assertWarehouseStageTransition(actor, current.orderStage, toStage);
    assertManagerStageCap(
      actor,
      {
        ownerId: current.ownerId,
        warehouseResponsibleUserId: current.warehouse?.responsibleUserId ?? null,
      },
      current.orderStage,
      toStage,
    );

    assertContactExternalCodeToLeaveNew(
      current.orderStage,
      toStage,
      current.contact?.externalCode,
    );

    const hasTtn = orderHasTtnRecord({
      deliveryData: current.deliveryData,
      hasOrderTtn: (current.ttns?.length ?? 0) > 0,
      hasShipmentTtn: (current.shipments?.length ?? 0) > 0,
    });

    const transitionGraph = await this.ordersPipelineConfig.getEffectiveTransitionGraph();
    validateOrderStageTransition(current.orderStage, toStage, {
      orderStage: current.orderStage,
      paymentType: current.paymentType,
      paidAmount: current.paidAmount,
      totalAmount: current.totalAmount,
      debtAmount: current.debtAmount,
      returnAdjustmentAmount: current.returnAdjustmentAmount,
      paymentDueDate: current.paymentDueDate,
      deliveryMethod: current.deliveryMethod,
      hasTtn,
    }, transitionGraph);

    if (this.riskPolicy && this.modules) {
      const riskEffective = await this.modules.isEffective(ModuleIds.RiskManagement);
      if (riskEffective) {
        const shipEval = await this.riskPolicy.evaluateShipGate({
          orderId: id,
          hasTtn,
          orderStage: toStage,
          deliveryMethod: current.deliveryMethod,
        });
        if (shipEval.outcome === "BLOCK") {
          const reason = shipEval.reasons[0]?.explanationUk ?? "Risk ship gate blocked stage transition";
          throw new BadRequestException(reason);
        }
      }
    }

    if (toStage === "COMPLETED") {
      const openReturnsCount = await this.prisma.orderReturn.count({
        where: { orderId: id, status: { not: "CLOSED" } },
      });
      if (openReturnsCount > 0) {
        throw new BadRequestException(
          "Cannot complete order while a return is in progress. Close the return first.",
        );
      }
      await assertOrderReadyForCompletion(this.prisma, id, {
        paymentType: current.paymentType,
        paidAmount: current.paidAmount,
        totalAmount: current.totalAmount,
        subtotalAmount: current.subtotalAmount ?? 0,
        debtAmount: current.debtAmount,
        returnAdjustmentAmount: current.returnAdjustmentAmount,
        fxWriteOffAmount: current.fxWriteOffAmount,
        paymentDueDate: current.paymentDueDate,
      });
    }

    await this.assertSerialsReadyForStage(id, current.orderStage, toStage);

    if (toStage === "RETURN_IN_PROGRESS") {
      const openReturnsCount = await this.prisma.orderReturn.count({
        where: { orderId: id, status: { not: "CLOSED" } },
      });
      if (openReturnsCount === 0) {
        throw new BadRequestException(
          "Cannot set stage RETURN_IN_PROGRESS: order has no active returns",
        );
      }
    }

    if (current.orderStage === "RETURN_IN_PROGRESS" && toStage === "RECEIVED") {
      const openReturnsCount = await this.prisma.orderReturn.count({
        where: { orderId: id, status: { not: "CLOSED" } },
      });
      if (openReturnsCount > 0) {
        throw new BadRequestException(
          "Cannot leave RETURN_IN_PROGRESS while a return is still open. Close the return first.",
        );
      }
    }

    if (toStage === "REFUSED") {
      if (!this.orderReturns) {
        throw new BadRequestException("Return service is not available for refusal");
      }
      const changedBy = actor?.id ?? "system";
      await this.orderReturns.applyCarrierRefusal(id);
      const after = await this.prisma.order.findUnique({
        where: { id },
        include: ORDER_INCLUDE,
      });
      if (!after) throw new NotFoundException("Order not found");
      const resultStage = (after.orderStage ?? "REFUSED") as OrderStage;
      await this.prisma.orderStatusHistory.create({
        data: {
          orderId: id,
          fromStatus: current.status ?? undefined,
          toStatus: orderStageToLegacyStatus(resultStage, {
            debtAmount: after.debtAmount,
          }),
          fromOrderStage: current.orderStage ?? undefined,
          toOrderStage: resultStage,
          changedBy,
          reason: reason ?? "Відмова до отримання",
        },
      });
      void this.warehouseNotifier.notifyStageChanged({
        orderId: id,
        fromStage: current.orderStage,
        toStage: resultStage,
        actor,
      });
      void this.integrations.notifyClientOrderStageChanged({
        orderId: id,
        fromStage: current.orderStage,
        toStage: resultStage,
      });
      return this.mapToEntity(after as unknown as Record<string, unknown>);
    }

    const deliveryStatus = orderStageToDeliveryStatus(toStage);
    const financialStatus = computeFinancialStatusFromOrder({
      paymentType: current.paymentType,
      paidAmount: current.paidAmount,
      totalAmount: current.totalAmount,
      debtAmount: current.debtAmount,
      paymentDueDate: current.paymentDueDate,
      orderStage: toStage,
    });
    const legacyStatus = orderStageToLegacyStatus(toStage, {
      debtAmount: current.debtAmount,
    });
    const refreshedExchangeRate = await this.freshExchangeRateOnConfirm(
      id,
      current.orderStage,
      toStage,
      current.currency,
      current.exchangeRate,
    );

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.orderStatusHistory.create({
        data: {
          orderId: id,
          fromStatus: current.status ?? undefined,
          toStatus: legacyStatus,
          fromOrderStage: current.orderStage ?? undefined,
          toOrderStage: toStage,
          changedBy,
          reason: reason ?? null,
        },
      });

      const next = await tx.order.update({
        where: { id },
        data: {
          orderStage: toStage,
          deliveryStatus,
          financialStatus,
          ...(refreshedExchangeRate != null ? { exchangeRate: refreshedExchangeRate } : {}),
        },
        include: ORDER_INCLUDE,
      });
      await this.materialReservations.applyReservationPolicy(id, toStage, tx);
      return next;
    });
    if (toStage === "CANCELED") {
      await this.integrations.recalcOrderFinance(id);
    }

    if (toStage === "READY_TO_SHIP") {
      this.settings
        .getGoogleSheetSecrets()
        .then(({ sendOnReadyToShip }) => {
          if (sendOnReadyToShip) {
            return this.integrations.sendOrderToSheet(id, { exportDate: new Date() });
          }
        })
        .catch((err) => {
          if (err instanceof Error) this.logger.error(`Send to sheet failed: ${err.message}`);
        });
    }

    void this.warehouseNotifier.notifyStageChanged({
      orderId: id,
      fromStage: current.orderStage,
      toStage,
      actor,
    });

    void this.integrations.notifyClientOrderStageChanged({
      orderId: id,
      fromStage: current.orderStage,
      toStage,
    });

    await syncMisPickOutboundForReplacementOrder(this.prisma, id, toStage);

    return this.mapToEntity(updated);
  }

  /**
   * Nightly job: pickup orders left at READY_TO_SHIP → SHIPPED.
   * Skips (logs) orders that fail business rules (e.g. unpaid prepayment).
   */
  async autoShipReadyPickupOrders(limit = 500): Promise<{
    candidates: number;
    shipped: number;
    failed: number;
  }> {
    const orders = await this.prisma.order.findMany({
      where: PICKUP_AUTO_SHIP_WHERE,
      select: { id: true, orderNumber: true },
      orderBy: { updatedAt: "asc" },
      take: Math.max(1, Math.min(limit, 2000)),
    });

    let shipped = 0;
    let failed = 0;
    for (const order of orders) {
      try {
        await this.setOrderStage(order.id, "SHIPPED", undefined, PICKUP_AUTO_SHIP_REASON);
        shipped += 1;
      } catch (e: unknown) {
        failed += 1;
        const msg = e instanceof Error ? e.message : String(e);
        this.logger.warn(
          `Pickup auto-ship skipped order ${order.orderNumber} (${order.id}): ${msg}`,
        );
      }
    }

    return { candidates: orders.length, shipped, failed };
  }

  /** Legacy endpoint: accepts legacy status, maps to orderStage and delegates to setOrderStage. */
  async setStatus(
    id: string,
    dto: { toStatus: OrderStatus; reason?: string | null; changedBy: string },
    actor?: AuthUser,
  ) {
    const toStage = legacyStatusToOrderStage(dto.toStatus);
    return this.setOrderStage(id, toStage, actor, dto.reason ?? null);
  }

  async getTimeline(orderId: string, actor?: AuthUser) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, ownerId: true },
    });
    if (!order) throw new NotFoundException("Order not found");
    if (actor) await this.assertOrderAccess(order, actor);

    const [history, activities, ttns] = await Promise.all([
      this.prisma.orderStatusHistory.findMany({
        where: { orderId },
        orderBy: { createdAt: "desc" },
      }),
      this.prisma.activity.findMany({
        where: { orderId },
        orderBy: { createdAt: "desc" },
      }),
      this.prisma.orderTtn.findMany({
        where: { orderId },
        orderBy: { createdAt: "desc" },
      }),
    ]);

    const items = [
      ...history.map((h) => {
        const toStage = (h as { toOrderStage?: string | null }).toOrderStage;
        const fromStage = (h as { fromOrderStage?: string | null }).fromOrderStage;
        const title =
          toStage != null ? `Stage → ${toStage}` : `Status → ${h.toStatus}`;
        return {
          id: h.id,
          type: "STATUS",
          at: h.createdAt,
          title,
          body: h.reason ?? null,
          meta: {
            from: fromStage ?? h.fromStatus,
            to: toStage ?? h.toStatus,
            changedBy: h.changedBy,
          },
        };
      }),
      ...activities.map((a) => ({
        id: a.id,
        type: "ACTIVITY",
        at: a.occurredAt ?? a.createdAt,
        title: a.title ?? a.type,
        body: a.body,
        meta: { activityType: a.type, createdBy: a.createdBy },
      })),
      ...ttns.map((t) => ({
        id: t.id,
        type: "TTN",
        at: t.createdAt,
        title: `TTN ${t.documentNumber}`,
        body: t.statusText ?? null,
        meta: { statusCode: t.statusCode, carrier: t.carrier, cost: t.cost },
      })),
    ].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());

    return { items };
  }

  /**
   * returnAdjustmentAmount from returns that already reduce the order,
   * using each line's current lineTotal (including a closed return repriced after close).
   */
  private async returnAdjustmentFromCurrentLines(
    orderId: string,
    totals: { subtotalAmount: number; totalAmount: number },
    db: Prisma.TransactionClient | PrismaService,
  ): Promise<number> {
    const returns = await db.orderReturn.findMany({
      where: { orderId },
      select: {
        status: true,
        reason: true,
        outboundWaivedAt: true,
        items: {
          select: {
            qtyReturned: true,
            orderItem: { select: { qty: true, lineTotal: true } },
          },
        },
      },
    });
    const financial = returns.filter((ret) =>
      countsTowardOrderReturnAdjustment({
        status: ret.status,
        reason: ret.reason,
        outboundWaivedAt: ret.outboundWaivedAt,
        items: [],
      }),
    );
    return computeReturnAdjustmentAmount(
      financial.map((ret) => ({
        items: ret.items.map((item) => ({
          qtyReturned: item.qtyReturned,
          orderItem: {
            qty: item.orderItem.qty,
            lineTotal: item.orderItem.lineTotal,
          },
        })),
      })),
      totals,
    );
  }

  private async recalcAndReturn(orderId: string, tx?: Prisma.TransactionClient) {
    const db = tx ?? this.prisma;
    const order = await db.order.findUnique({
      where: { id: orderId },
      include: ORDER_INCLUDE,
    });
    if (!order) throw new NotFoundException("Order not found");

    const subtotal = order.items.reduce((sum, it) => sum + (it.lineTotal ?? 0), 0);
    const a = this.calc(subtotal, order.discountAmount, order.paidAmount);
    // Price, qty, discount and promo edits land here after line totals are saved.
    // Reprice every return that already reduces the order from the current lineTotal, then debt.
    const returnAdjustment = await this.returnAdjustmentFromCurrentLines(
      orderId,
      { subtotalAmount: a.subtotal, totalAmount: a.total },
      db,
    );
    const fxWriteOff = Math.max(0, Number(order.fxWriteOffAmount ?? 0));
    const { effectiveTotal, debtAmount, creditAmount } = computeOrderDebtAndCredit({
      totalAmount: a.total,
      returnAdjustmentAmount: returnAdjustment,
      paidAmount: a.paid,
      fxWriteOffAmount: fxWriteOff,
      orderStage: order.orderStage,
    });
    const financialStatus = computeFinancialStatusFromOrder({
      paymentType: order.paymentType,
      totalAmount: effectiveTotal,
      paidAmount: order.paidAmount,
      debtAmount,
      paymentDueDate: order.paymentDueDate,
      orderStage: order.orderStage ?? undefined,
    });

    const updated = await db.order.update({
      where: { id: orderId },
      data: {
        subtotalAmount: a.subtotal,
        totalAmount: a.total,
        returnAdjustmentAmount: returnAdjustment,
        debtAmount,
        creditAmount,
        financialStatus,
      },
      include: ORDER_INCLUDE,
    });

    return this.mapToEntity(updated);
  }

  async addItemSerial(orderId: string, itemId: string, rawSerial: unknown, actor?: AuthUser) {
    const enabled = (await this.settings.getOrderSerialNumbers()).enabled;
    if (!enabled) {
      throw new BadRequestException("Облік серійних номерів вимкнено в налаштуваннях CRM.");
    }

    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, ownerId: true, orderStage: true },
    });
    if (!order) throw new NotFoundException("Order not found");
    if (actor) await this.assertOrderAccess(order, actor);
    this.assertSerialsEditable(order.orderStage);

    const item = await this.prisma.orderItem.findFirst({
      where: { id: itemId, orderId },
      select: { id: true, qty: true },
    });
    if (!item) throw new NotFoundException("Order item not found");

    let serial: string;
    try {
      serial = normalizeSerial(rawSerial);
    } catch (e) {
      if (e instanceof SerialNormalizeError) {
        throw new BadRequestException(serialNormalizeMessage(e.reason));
      }
      throw e;
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        const count = await tx.orderItemSerial.count({ where: { orderItemId: itemId } });
        if (count >= item.qty) {
          throw new BadRequestException(
            `Для цієї позиції вже відскановано ${item.qty} серійних номерів.`,
          );
        }
        const created = await tx.orderItemSerial.create({
          data: {
            orderItemId: itemId,
            serial,
            serialKey: serialKey(serial),
            createdById: actor?.id ?? null,
          },
        });
        const after = await tx.orderItemSerial.count({ where: { orderItemId: itemId } });
        if (after > item.qty) {
          await tx.orderItemSerial.delete({ where: { id: created.id } });
          throw new BadRequestException(
            `Для цієї позиції вже відскановано ${item.qty} серійних номерів.`,
          );
        }
      });
    } catch (e) {
      if (e instanceof BadRequestException) throw e;
      if (isUniqueConstraintError(e)) {
        throw new ConflictException("Цей серійний номер уже записаний.");
      }
      throw e;
    }

    return this.listItemSerials(itemId);
  }

  async removeItemSerial(orderId: string, itemId: string, serialId: string, actor?: AuthUser) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, ownerId: true, orderStage: true },
    });
    if (!order) throw new NotFoundException("Order not found");
    if (actor) await this.assertOrderAccess(order, actor);
    this.assertSerialsEditable(order.orderStage);

    const item = await this.prisma.orderItem.findFirst({
      where: { id: itemId, orderId },
      select: { id: true },
    });
    if (!item) throw new NotFoundException("Order item not found");

    const existing = await this.prisma.orderItemSerial.findFirst({
      where: { id: serialId, orderItemId: itemId },
      select: { id: true },
    });
    if (!existing) throw new NotFoundException("Серійний номер не знайдено");

    await this.prisma.orderItemSerial.delete({ where: { id: serialId } });
    return this.listItemSerials(itemId);
  }

  private assertSerialsEditable(stage: OrderStage | null) {
    if (serialsEditableAtStage(stage)) return;
    throw new BadRequestException(
      "Серійні номери можна змінювати лише до стадії «Готово до відправки».",
    );
  }

  private async listItemSerials(itemId: string) {
    const serials = await this.prisma.orderItemSerial.findMany({
      where: { orderItemId: itemId },
      select: { id: true, serial: true },
      orderBy: { createdAt: "asc" },
    });
    return { orderItemId: itemId, serials };
  }

  private async assertSerialsReadyForStage(
    orderId: string,
    from: OrderStage | null,
    to: OrderStage,
  ) {
    if (!enteringShipmentRequiresSerials(from, to)) return;
    const enabled = (await this.settings.getOrderSerialNumbers()).enabled;
    if (!enabled) return;

    const items = await this.prisma.orderItem.findMany({
      where: { orderId },
      select: { qty: true, _count: { select: { serials: true } } },
    });
    const gaps = items.filter((it) => it._count.serials !== it.qty);
    if (gaps.length === 0) return;
    throw new BadRequestException(
      `Не можна перевести замовлення далі: серійний номер потрібен на кожну штуку (${gaps.length} поз. не заповнені).`,
    );
  }

  private async assertSplitKeepsSerials(
    plans: Array<{ itemId: string; keepQty: number; moveQty: number }>,
  ) {
    const moving = plans.filter((p) => p.moveQty > 0);
    if (moving.length === 0) return;
    const enabled = (await this.settings.getOrderSerialNumbers()).enabled;
    if (!enabled) return;

    const counts = await this.prisma.orderItemSerial.groupBy({
      by: ["orderItemId"],
      where: { orderItemId: { in: moving.map((p) => p.itemId) } },
      _count: { _all: true },
    });
    const byId = new Map(counts.map((c) => [c.orderItemId, c._count._all]));
    for (const plan of moving) {
      const serialCount = byId.get(plan.itemId) ?? 0;
      if (plan.keepQty === 0 && serialCount > 0) {
        throw new BadRequestException(
          "Приберіть серійні номери з позиції, яку знімаєте зі збірки.",
        );
      }
      if (plan.keepQty > 0 && serialCount !== plan.keepQty) {
        throw new BadRequestException(
          `Відскануйте серійний номер на кожну зібрану штуку (потрібно ${plan.keepQty}, є ${serialCount}).`,
        );
      }
    }
  }

  private mapToEntity(o: Record<string, unknown>) {
    const items = (o.items as Array<Record<string, unknown>> | undefined) ?? [];
    const parentOrder = o.parentOrder as { id: string; orderNumber: string } | null | undefined;
    const childOrders =
      (o.childOrders as Array<{ id: string; orderNumber: string; orderStage: string | null }> | undefined) ??
      [];

    return {
      id: o.id,
      orderNumber: o.orderNumber,
      orderSource: o.orderSource ?? null,
      parentOrderId: o.parentOrderId ?? null,
      parent: parentOrder ? { id: parentOrder.id, orderNumber: parentOrder.orderNumber } : null,
      children: childOrders.map((c) => ({
        id: c.id,
        orderNumber: c.orderNumber,
        orderStage: c.orderStage ?? null,
      })),
      companyId: o.companyId ?? null,
      clientId: o.clientId ?? null,
      contactId: o.contactId ?? null,
      ownerId: o.ownerId ?? null,
      status: o.status,
      currency: o.currency,
      subtotalAmount: o.subtotalAmount,
      discountAmount: o.discountAmount,
      totalAmount: o.totalAmount,
      paidAmount: o.paidAmount,
      debtAmount: o.debtAmount,
      creditAmount: o.creditAmount != null ? Number(o.creditAmount) : 0,
      paymentStatus: computePaymentStatus({
        totalAmount: Number(o.totalAmount) || 0,
        paidAmount: Number(o.paidAmount) || 0,
        debtAmount: o.debtAmount != null ? Number(o.debtAmount) : null,
        returnAdjustmentAmount:
          o.returnAdjustmentAmount != null ? Number(o.returnAdjustmentAmount) : null,
        fxWriteOffAmount: o.fxWriteOffAmount != null ? Number(o.fxWriteOffAmount) : null,
      }),
      comment: o.comment ?? null,
      deliveryMethod: o.deliveryMethod ?? null,
      paymentMethod: o.paymentMethod ?? null,
      bankAccountId: o.bankAccountId ?? null,
      bankAccount: o.bankAccount ?? null,
      warehouseId: o.warehouseId ?? null,
      warehouse: o.warehouse ?? null,
      documentsRequested: o.documentsRequested ?? null,
      paymentType: o.paymentType ?? null,
      deliveryData: o.deliveryData ?? null,
      invoiceNumber: o.invoiceNumber ?? null,
      invoiceDate: o.invoiceDate ?? null,
      waybillNumber: o.waybillNumber ?? null,
      waybillDate: o.waybillDate ?? null,
      exchangeRate: o.exchangeRate ?? null,
      orderStage: o.orderStage ?? null,
      deliveryStatus: o.deliveryStatus ?? null,
      financialStatus: o.financialStatus ?? null,
      legacySource: o.legacySource ?? null,
      paymentDueDate: o.paymentDueDate ?? null,
      returnAdjustmentAmount: o.returnAdjustmentAmount ?? null,
      fxWriteOffAmount: o.fxWriteOffAmount ?? 0,
      fxWriteOffNote: o.fxWriteOffNote ?? null,
      fxWriteOffAt: o.fxWriteOffAt ?? null,
      createdAt: o.createdAt,
      updatedAt: o.updatedAt,
      company: o.company ?? null,
      client: o.client ?? null,
      contact: o.contact ?? null,
      storeAttribution: publicOrderAttribution(o.storeAttribution),
      items: items.map((it) => ({
        id: it.id,
        productId: it.productId,
        productName:
          (it.product as { name?: string } | null)?.name ??
          (it as { productNameSnapshot?: string | null }).productNameSnapshot ??
          "",
        qty: it.qty,
        price: it.price,
        discountPercent: it.discountPercent ?? 0,
        promoType: it.promoType ?? null,
        lineTotal: it.lineTotal,
        product: it.product ?? null,
        serials: Array.isArray(it.serials)
          ? (it.serials as Array<{ id: string; serial: string }>).map((s) => ({
              id: s.id,
              serial: s.serial,
            }))
          : [],
      })),
      ttns: o.ttns ?? [],
      shipments: o.shipments ?? [],
    };
  }
}

function isUniqueConstraintError(e: unknown): boolean {
  return (
    typeof e === "object" &&
    e !== null &&
    "code" in e &&
    (e as { code?: string }).code === "P2002"
  );
}
