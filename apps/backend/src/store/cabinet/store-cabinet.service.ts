import { ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { randomBytes } from "crypto";
import { hashPassword } from "../../auth/password";
import { PrismaService } from "../../prisma/prisma.service";

type TtnSummary = {
  documentNumber: string;
  statusText: string | null;
  estimatedDeliveryDate: string | null;
};

@Injectable()
export class StoreCabinetService {
  constructor(private readonly prisma: PrismaService) {}

  async getMe(contactId: string) {
    let contact = await this.prisma.contact.findUnique({
      where: { id: contactId },
      include: {
        customer: { select: { id: true, email: true, createdAt: true } },
        telegramAccounts: { select: { id: true, username: true } },
      },
    });
    if (!contact) throw new NotFoundException("Contact not found");
    // Mini App can resolve a CRM contact before the store Customer row exists.
    if (!contact.customer) {
      try {
        await this.prisma.customer.create({
          data: {
            contactId,
            email: null,
            passwordHash: hashPassword(randomBytes(24).toString("hex")),
          },
        });
      } catch {
        /* concurrent create — re-read below */
      }
      contact = await this.prisma.contact.findUnique({
        where: { id: contactId },
        include: {
          customer: { select: { id: true, email: true, createdAt: true } },
          telegramAccounts: { select: { id: true, username: true } },
        },
      });
      if (!contact) throw new NotFoundException("Contact not found");
    }
    if (!contact.customer) throw new ForbiddenException("Customer account not found");
    return {
      contactId: contact.id,
      firstName: contact.firstName,
      lastName: contact.lastName,
      phone: contact.phone,
      email: contact.customer.email,
      region: contact.region ?? null,
      telegramLinked: contact.telegramAccounts.length > 0,
      telegramUsername: contact.telegramAccounts[0]?.username ?? null,
    };
  }

  async updateMe(
    contactId: string,
    dto: { firstName?: string; lastName?: string; email?: string | null; region?: string | null },
  ) {
    const contact = await this.prisma.contact.findUnique({
      where: { id: contactId },
      include: { customer: { select: { id: true } } },
    });
    if (!contact) throw new NotFoundException("Contact not found");
    if (!contact.customer) throw new ForbiddenException("Customer account not found");

    const contactData: { firstName?: string; lastName?: string; region?: string | null } = {};
    if (dto.firstName !== undefined) contactData.firstName = dto.firstName.trim();
    if (dto.lastName !== undefined) contactData.lastName = dto.lastName.trim();
    if (dto.region !== undefined) {
      const trimmed = dto.region?.trim() || null;
      contactData.region = trimmed;
    }

    const customerData: { email?: string | null } = {};
    if (dto.email !== undefined) customerData.email = dto.email?.trim() || null;

    await this.prisma.$transaction([
      ...(Object.keys(contactData).length > 0
        ? [
            this.prisma.contact.update({
              where: { id: contactId },
              data: contactData,
            }),
          ]
        : []),
      ...(Object.keys(customerData).length > 0
        ? [
            this.prisma.customer.update({
              where: { id: contact.customer.id },
              data: customerData,
            }),
          ]
        : []),
    ]);

    return this.getMe(contactId);
  }

  async getOrders(contactId: string, page = 1, pageSize = 50) {
    const skip = (Math.max(1, page) - 1) * Math.min(100, Math.max(1, pageSize));
    const take = Math.min(100, Math.max(1, pageSize));
    const [items, total] = await Promise.all([
      this.prisma.order.findMany({
        where: { clientId: contactId },
        orderBy: { createdAt: "desc" },
        skip,
        take,
        select: {
          id: true,
          orderNumber: true,
          status: true,
          currency: true,
          exchangeRate: true,
          totalAmount: true,
          paidAmount: true,
          debtAmount: true,
          deliveryMethod: true,
          paymentMethod: true,
          createdAt: true,
        },
      }),
      this.prisma.order.count({ where: { clientId: contactId } }),
    ]);
    return {
      items: items.map((o) => ({
        id: o.id,
        orderNumber: o.orderNumber,
        status: o.status,
        currency: o.currency,
        exchangeRate: o.exchangeRate,
        totalAmount: o.totalAmount,
        paidAmount: o.paidAmount,
        debtAmount: o.debtAmount,
        deliveryMethod: o.deliveryMethod,
        paymentMethod: o.paymentMethod,
        createdAt: o.createdAt,
      })),
      total,
      page,
      pageSize: take,
    };
  }

  private async resolveLatestTtn(orderId: string): Promise<TtnSummary | null> {
    const ttnSelect = {
      documentNumber: true,
      statusText: true,
      estimatedDeliveryDate: true,
    } as const;

    const direct = await this.prisma.orderTtn.findFirst({
      where: { orderId },
      orderBy: { updatedAt: "desc" },
      select: ttnSelect,
    });
    if (direct?.documentNumber) {
      return {
        documentNumber: direct.documentNumber,
        statusText: direct.statusText ?? null,
        estimatedDeliveryDate: direct.estimatedDeliveryDate
          ? direct.estimatedDeliveryDate.toISOString()
          : null,
      };
    }

    const viaShipment = await this.prisma.orderTtn.findFirst({
      where: { shipment: { orderId } },
      orderBy: { updatedAt: "desc" },
      select: ttnSelect,
    });
    if (!viaShipment?.documentNumber) return null;
    return {
      documentNumber: viaShipment.documentNumber,
      statusText: viaShipment.statusText ?? null,
      estimatedDeliveryDate: viaShipment.estimatedDeliveryDate
        ? viaShipment.estimatedDeliveryDate.toISOString()
        : null,
    };
  }

  async getOrderById(contactId: string, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, clientId: contactId },
      include: {
        items: { include: { product: { select: { sku: true, name: true, unit: true } } } },
      },
    });
    if (!order) throw new NotFoundException("Order not found");
    const ttn = await this.resolveLatestTtn(order.id);
    return {
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      currency: order.currency,
      exchangeRate: order.exchangeRate,
      totalAmount: order.totalAmount,
      paidAmount: order.paidAmount,
      debtAmount: order.debtAmount,
      deliveryMethod: order.deliveryMethod,
      paymentMethod: order.paymentMethod,
      deliveryData: order.deliveryData,
      comment: order.comment,
      createdAt: order.createdAt,
      ttn,
      items: order.items.map((i) => ({
        id: i.id,
        productId: i.productId,
        sku: i.product?.sku ?? null,
        name: i.product?.name ?? i.productNameSnapshot ?? "",
        unit: i.product?.unit ?? "",
        qty: i.qty,
        price: i.price,
        lineTotal: i.lineTotal,
      })),
    };
  }

  async getPayments(contactId: string, page = 1, pageSize = 50) {
    const skip = (Math.max(1, page) - 1) * Math.min(100, Math.max(1, pageSize));
    const take = Math.min(100, Math.max(1, pageSize));
    const [items, total] = await Promise.all([
      this.prisma.payment.findMany({
        where: { contactId },
        orderBy: { paidAt: "desc" },
        skip,
        take,
        include: { order: { select: { orderNumber: true } } },
      }),
      this.prisma.payment.count({ where: { contactId } }),
    ]);
    return {
      items: items.map((p) => ({
        id: p.id,
        orderId: p.orderId,
        orderNumber: p.order?.orderNumber ?? null,
        amount: Number(p.amount),
        currency: p.currency,
        paidAt: p.paidAt,
        status: p.status,
      })),
      total,
      page,
      pageSize: take,
    };
  }
}
