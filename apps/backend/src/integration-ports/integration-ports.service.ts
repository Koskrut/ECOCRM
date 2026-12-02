import { Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { AuthUser } from "../auth/auth.types";

export type OrderSheetExportOptions = {
  exportDate: Date;
};

export type OrderPaymentsReaderPort = {
  listByOrderId(orderId: string, actor?: AuthUser): Promise<unknown>;
};

export type OrderSheetExporterPort = {
  sendOrderToSheet(orderId: string, options: OrderSheetExportOptions): Promise<unknown>;
};

export type ContactSheetExporterPort = {
  sendContactToSheet(contactId: string): Promise<unknown>;
};

export type OfficeToolsOrderSenderPort = {
  isActive(): Promise<boolean>;
  sendOrder(orderId: string, options: OrderSheetExportOptions): Promise<unknown>;
};

export type OrderFinancePort = {
  recalcOrder(orderId: string): Promise<void>;
};

export type StoreBankAccountPort = {
  resolveStoreDefaultBankAccountIdForCheckout(): Promise<string | null>;
};

export type StoreNpDirectoryCityQuery = {
  q: string;
  limit?: number;
};

export type StoreNpDirectoryWarehouseQuery = {
  cityRef: string;
  q: string;
  limit?: number;
  type?: "WAREHOUSE" | "POSTOMAT";
};

export type StoreNpDirectoryStreetQuery = {
  cityRef: string;
  q: string;
  limit?: number;
  browse?: boolean;
};

export type StoreNpDirectoryPort = {
  searchCities(query: StoreNpDirectoryCityQuery): Promise<unknown>;
  searchWarehouses(query: StoreNpDirectoryWarehouseQuery): Promise<unknown>;
  searchStreets(query: StoreNpDirectoryStreetQuery): Promise<unknown>;
};

export type MessengerPort = {
  sendMessageToChat(chatId: string, text: string): Promise<unknown>;
};

export type ClientOrderNotifyPort = {
  notifyOrderStageChanged(params: {
    orderId: string;
    fromStage: import("@prisma/client").OrderStage | null;
    toStage: import("@prisma/client").OrderStage;
  }): Promise<void>;
  notifyTtnStatusChanged(params: {
    orderId: string;
    documentNumber: string | null;
    statusText: string | null;
    estimatedDeliveryDate: Date | null;
  }): Promise<void>;
};

export type ClientBalancePort = {
  getReturnSettlementPreview(returnId: string, actor?: AuthUser): Promise<unknown>;
  settleReturn(returnId: string, dto: import("../client-balances/dto/settle-return.dto").SettleReturnDto, actor?: AuthUser): Promise<unknown>;
};

@Injectable()
export class IntegrationPortsService {
  private orderPaymentsReader: OrderPaymentsReaderPort | null = null;
  private orderSheetExporter: OrderSheetExporterPort | null = null;
  private contactSheetExporter: ContactSheetExporterPort | null = null;
  private officeToolsOrderSender: OfficeToolsOrderSenderPort | null = null;
  private orderFinance: OrderFinancePort | null = null;
  private clientBalance: ClientBalancePort | null = null;
  private storeBankAccount: StoreBankAccountPort | null = null;
  private storeNpDirectory: StoreNpDirectoryPort | null = null;
  private messenger: MessengerPort | null = null;
  private clientOrderNotify: ClientOrderNotifyPort | null = null;

  registerOrderPaymentsReader(port: OrderPaymentsReaderPort): void {
    this.orderPaymentsReader = port;
  }

  registerOrderSheetExporter(port: OrderSheetExporterPort): void {
    this.orderSheetExporter = port;
  }

  registerContactSheetExporter(port: ContactSheetExporterPort): void {
    this.contactSheetExporter = port;
  }

  registerOfficeToolsOrderSender(port: OfficeToolsOrderSenderPort): void {
    this.officeToolsOrderSender = port;
  }

  registerOrderFinance(port: OrderFinancePort): void {
    this.orderFinance = port;
  }

  registerClientBalance(port: ClientBalancePort): void {
    this.clientBalance = port;
  }

  registerStoreBankAccount(port: StoreBankAccountPort): void {
    this.storeBankAccount = port;
  }

  registerStoreNpDirectory(port: StoreNpDirectoryPort): void {
    this.storeNpDirectory = port;
  }

  registerMessenger(port: MessengerPort): void {
    this.messenger = port;
  }

  registerClientOrderNotify(port: ClientOrderNotifyPort): void {
    this.clientOrderNotify = port;
  }

  listOrderPaymentsByOrderId(orderId: string, actor?: AuthUser): Promise<unknown> {
    if (!this.orderPaymentsReader) throw new NotFoundException();
    return this.orderPaymentsReader.listByOrderId(orderId, actor);
  }

  async sendOrderToSheet(orderId: string, options: OrderSheetExportOptions): Promise<unknown> {
    if (this.officeToolsOrderSender && (await this.officeToolsOrderSender.isActive())) {
      return this.officeToolsOrderSender.sendOrder(orderId, options);
    }
    if (!this.orderSheetExporter) {
      throw new ServiceUnavailableException("Google Sheet integration is not available");
    }
    return this.orderSheetExporter.sendOrderToSheet(orderId, options);
  }

  async sendContactToSheet(contactId: string): Promise<unknown> {
    if (!this.contactSheetExporter) {
      throw new ServiceUnavailableException("Google Sheet integration is not available");
    }
    return this.contactSheetExporter.sendContactToSheet(contactId);
  }

  async recalcOrderFinance(orderId: string): Promise<void> {
    await this.orderFinance?.recalcOrder(orderId);
  }

  getReturnSettlementPreview(returnId: string, actor?: AuthUser): Promise<unknown> {
    if (!this.clientBalance) throw new NotFoundException("Client balance integration is not available");
    return this.clientBalance.getReturnSettlementPreview(returnId, actor);
  }

  settleReturn(
    returnId: string,
    dto: import("../client-balances/dto/settle-return.dto").SettleReturnDto,
    actor?: AuthUser,
  ): Promise<unknown> {
    if (!this.clientBalance) throw new NotFoundException("Client balance integration is not available");
    return this.clientBalance.settleReturn(returnId, dto, actor);
  }

  resolveStoreDefaultBankAccountIdForCheckout(): Promise<string | null> {
    return this.storeBankAccount?.resolveStoreDefaultBankAccountIdForCheckout() ?? Promise.resolve(null);
  }

  searchNpCities(query: StoreNpDirectoryCityQuery): Promise<unknown> {
    if (!this.storeNpDirectory) throw new NotFoundException();
    return this.storeNpDirectory.searchCities(query);
  }

  searchNpWarehouses(query: StoreNpDirectoryWarehouseQuery): Promise<unknown> {
    if (!this.storeNpDirectory) throw new NotFoundException();
    return this.storeNpDirectory.searchWarehouses(query);
  }

  searchNpStreets(query: StoreNpDirectoryStreetQuery): Promise<unknown> {
    if (!this.storeNpDirectory) throw new NotFoundException();
    return this.storeNpDirectory.searchStreets(query);
  }

  sendMessageToChat(chatId: string, text: string): Promise<unknown> {
    if (!this.messenger) throw new ServiceUnavailableException("Messenger integration is not available");
    return this.messenger.sendMessageToChat(chatId, text);
  }

  async notifyClientOrderStageChanged(params: {
    orderId: string;
    fromStage: import("@prisma/client").OrderStage | null;
    toStage: import("@prisma/client").OrderStage;
  }): Promise<void> {
    await this.clientOrderNotify?.notifyOrderStageChanged(params);
  }

  async notifyClientTtnStatusChanged(params: {
    orderId: string;
    documentNumber: string | null;
    statusText: string | null;
    estimatedDeliveryDate: Date | null;
  }): Promise<void> {
    await this.clientOrderNotify?.notifyTtnStatusChanged(params);
  }
}
