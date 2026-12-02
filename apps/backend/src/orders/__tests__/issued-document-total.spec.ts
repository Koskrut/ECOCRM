import assert from "node:assert/strict";
import test from "node:test";
import { applyReturnsToIssuedOrder } from "../order-document-net.utils";
import {
  formatUaMoney,
  issuedDocumentAmountUah,
  lineSumKopecks,
  OrdersDocumentsService,
  sumFormattedLineAmountsUah,
} from "../orders-documents.service";
import { OrdersService } from "../orders.service";

/**
 * Shape of order 14159: rate 45.5, a CLOSED return frozen at 4 × 41 = 164 USD,
 * then the returned line is priced up. The row that stays is 28 USD.
 * This test does not read or write that order or its payment requests.
 */
test("returned line priced up after close drops off the form; total, debt and QR match the rows left", async () => {
  const orderId = "order-like-14159";
  const items = [
    {
      id: "keep",
      orderId,
      productId: "p-030",
      qty: 1,
      price: 28,
      discountPercent: 0,
      promoType: null as string | null,
      lineTotal: 28,
      qtyShipped: 0,
    },
    {
      id: "returned",
      orderId,
      productId: "p-031",
      qty: 4,
      price: 41,
      discountPercent: 0,
      promoType: null as string | null,
      lineTotal: 164,
      qtyShipped: 0,
    },
  ];

  let saved: Record<string, unknown> | null = null;
  const orderRow = () => ({
    id: orderId,
    ownerId: "user-1",
    orderNumber: "14159",
    orderStage: "RECEIVED" as const,
    currency: "USD",
    exchangeRate: 45.5,
    discountAmount: 0,
    paidAmount: 0,
    returnAdjustmentAmount: 164,
    fxWriteOffAmount: 0,
    paymentType: null,
    paymentDueDate: null,
    subtotalAmount: items.reduce((sum, item) => sum + item.lineTotal, 0),
    totalAmount: items.reduce((sum, item) => sum + item.lineTotal, 0),
    items,
  });

  const prisma = {
    order: {
      findUnique: async (args: { include?: unknown }) => {
        const row = orderRow();
        if (args.include) return row;
        return {
          id: row.id,
          ownerId: row.ownerId,
          orderStage: row.orderStage,
          totalAmount: row.totalAmount,
        };
      },
      update: async (args: { data: Record<string, unknown> }) => {
        saved = args.data;
        return { ...orderRow(), ...args.data, items };
      },
    },
    orderItem: {
      findFirst: async (args: { where: { id: string; orderId: string } }) =>
        items.find((item) => item.id === args.where.id && item.orderId === args.where.orderId) ??
        null,
      findMany: async () => items,
      update: async (args: { where: { id: string }; data: Partial<(typeof items)[number]> }) => {
        const item = items.find((row) => row.id === args.where.id);
        if (!item) throw new Error("missing item");
        Object.assign(item, args.data);
        return item;
      },
    },
    orderReturn: {
      findMany: async () => [
        {
          status: "CLOSED",
          reason: "CUSTOMER_CHANGE",
          outboundWaivedAt: null,
          items: [{ qtyReturned: 4, orderItem: items.find((item) => item.id === "returned") }],
        },
      ],
    },
  };

  const orders = new OrdersService(
    prisma as never,
    {} as never,
    {
      getOrderLineDiscounts: async () => ({ percents: [5, 10, 15], promos: [], catalog: [] }),
    } as never,
    {} as never,
    {} as never,
    {} as never,
    { notifyQtyChanged: async () => undefined } as never,
    {} as never,
    { syncActiveReservationsForOrder: async () => undefined } as never,
  );

  const updated = await orders.updateItem(orderId, "returned", { price: 48 });

  assert.equal(items.find((item) => item.id === "returned")!.lineTotal, 192);
  assert.equal(saved!.totalAmount, 220);
  assert.equal(saved!.returnAdjustmentAmount, 192);
  assert.equal(saved!.debtAmount, 28);
  assert.equal(updated.debtAmount, 28);
  assert.equal(updated.returnAdjustmentAmount, 192);

  const blank = {
    id: orderId,
    orderNumber: "14159",
    currency: "USD",
    exchangeRate: 45.5,
    totalAmount: 220,
    returnAdjustmentAmount: 164,
    contact: null,
    company: null,
    bankAccount: {
      id: "ba1",
      name: "ФОП",
      iban: "UA623052990000026000050606316",
      documentRequisites: {
        legalName: "ФОП Ковальова Юлія Вікторівна",
        iban: "UA623052990000026000050606316",
        mfo: "305299",
        bankName: "Приват",
        edrpou: "3195800969",
      },
    },
    items: [
      {
        id: "keep",
        qty: 1,
        price: 28,
        lineTotal: 28,
        productNameSnapshot: "07.030",
        product: { id: "p-030", sku: "07.030", name: "07.030", unit: "шт" },
      },
      {
        id: "returned",
        qty: 4,
        price: 48,
        lineTotal: 192,
        productNameSnapshot: "07.031",
        product: { id: "p-031", sku: "07.031", name: "07.031", unit: "шт" },
      },
    ],
    returns: [
      {
        status: "CLOSED",
        reason: "CUSTOMER_CHANGE" as const,
        outboundWaivedAt: null,
        items: [{ orderItemId: "returned", qtyReturned: 4 }],
      },
    ],
  };

  const issued = applyReturnsToIssuedOrder(blank);
  assert.deepEqual(
    issued.items.map((item) => item.product?.sku),
    ["07.030"],
  );
  const column = formatUaMoney(lineSumKopecks(issued.items[0]!.lineTotal ?? 0, blank) / 100);
  const together = sumFormattedLineAmountsUah(issued.items, blank);
  assert.equal(column, "1 274,00");
  assert.equal(formatUaMoney(together), column);
  assert.equal(issuedDocumentAmountUah(issued), together);
  assert.notEqual(together, 2548);

  const created: number[] = [];
  const documents = new OrdersDocumentsService(
    {
      paymentRequest: {
        findMany: async () => [
          {
            status: "PENDING",
            expiresAt: new Date(Date.now() + 86_400_000),
            publicToken: "req-59878",
            amount: 59878,
          },
          {
            status: "PENDING",
            expiresAt: new Date(Date.now() + 86_400_000),
            publicToken: "req-2548",
            amount: 2548,
          },
        ],
      },
    } as never,
    {
      create: async (_id: string, dto: { amount: number }) => {
        created.push(dto.amount);
        return { publicToken: "req-1274" };
      },
    } as never,
    { getStoreConfig: async () => ({ crmPayPageUrl: "https://crm.example.com" }) } as never,
  );
  const block = await documents.buildInvoicePaymentBlock(blank as never);
  assert.ok(block);
  assert.equal(block!.amountUah, together);
  assert.equal(block!.payUrl, "https://crm.example.com/pay/req-1274");
  assert.deepEqual(created, [1274]);
  assert.equal(updated.debtAmount, issued.items[0]!.lineTotal);
});
