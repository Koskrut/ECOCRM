import {
  BadRequestException,
  ConflictException,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import { randomBytes } from "crypto";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { SettingsService } from "../settings/settings.service";
import { IntegrationPortsService } from "../integration-ports/integration-ports.service";
import type { User } from "@prisma/client";
import { UserRole } from "@prisma/client";
import type { LoginDto } from "./dto/login.dto";
import type { RegisterDto } from "./dto/register.dto";
import { signJwt, verifyJwtAllowExpired } from "./jwt";
import { hashPassword, verifyPassword, needsRehash } from "./password";
import { isTelegramAuthDateValid, verifyTelegramLoginHash } from "./telegram-widget";
import {
  allocateUniqueUsername,
  getLoginIdentifier,
  normalizeUsername,
  usernameBaseFromEmail,
} from "./username.util";

export type AuthResponse = {
  token: string;
  user: {
    id: string;
    email: string;
    fullName: string;
    role: UserRole;
  };
};

const RESET_CODE_LENGTH = 6;
const RESET_CODE_TTL_MINUTES = 15;
const TELEGRAM_LINK_TOKEN_TTL_MINUTES = 10;
const RESET_REQUEST_COOLDOWN_MS = 60_000;
const RESET_ATTEMPT_LIMIT = 5;

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly integrations: IntegrationPortsService,
  ) {}

  public async register(dto: RegisterDto): Promise<AuthResponse> {
    const emailNorm = dto.email.trim().toLowerCase();
    const existing = await this.prisma.user.findUnique({
      where: { email: emailNorm },
    });

    if (existing) {
      throw new ConflictException("User with this email already exists");
    }

    const usersCount = await this.prisma.user.count();
    const role = usersCount === 0 ? (dto.role ?? UserRole.ADMIN) : UserRole.MANAGER;

    const usernameTaken = async (candidate: string) =>
      Boolean(await this.prisma.user.findUnique({ where: { username: candidate } }));

    let username: string;
    if (dto.username?.trim()) {
      username = normalizeUsername(dto.username);
      if (await usernameTaken(username)) {
        throw new ConflictException("Username already taken");
      }
    } else {
      username = await allocateUniqueUsername(usernameTaken, usernameBaseFromEmail(emailNorm));
    }

    const user = await this.prisma.user.create({
      data: {
        email: emailNorm,
        username,
        fullName: dto.fullName,
        passwordHash: hashPassword(dto.password),
        role,
      },
    });

    return this.buildAuthResponse(user);
  }

  public async login(dto: LoginDto): Promise<AuthResponse> {
    const idRaw = getLoginIdentifier(dto);
    const user = await this.findUserByLoginRaw(idRaw);

    if (!user || !verifyPassword(dto.password, user.passwordHash)) {
      throw new UnauthorizedException("Invalid login or password");
    }

    if (!user.isActive) {
      throw new UnauthorizedException("User is inactive");
    }

    if (needsRehash(user.passwordHash)) {
      const newHash = hashPassword(dto.password);
      await this.prisma.user.update({
        where: { id: user.id },
        data: { passwordHash: newHash },
      });
    }

    return this.buildAuthResponse(user);
  }

  /**
   * Issue a new 12h access token from a still-signed JWT, even if it expired
   * within the last 7 days. Used by the field app on long shifts.
   */
  public async refresh(token: string): Promise<AuthResponse> {
    const raw = token.trim();
    if (!raw) {
      throw new UnauthorizedException("Token is required");
    }
    let payload: { sub?: string };
    try {
      payload = verifyJwtAllowExpired<{ sub?: string }>(
        raw,
        this.getJwtSecret(),
        60 * 60 * 24 * 7,
      );
    } catch {
      throw new UnauthorizedException("Invalid or expired token");
    }
    if (!payload.sub) {
      throw new UnauthorizedException("Invalid token");
    }
    const user = await this.prisma.user.findFirst({
      where: { id: payload.sub, isActive: true },
    });
    if (!user) {
      throw new UnauthorizedException("User not found");
    }
    return this.buildAuthResponse(user);
  }

  /** Request password reset: send 6-digit code to Telegram if user has it linked, else suggest connecting. */
  async requestPasswordReset(email: string): Promise<{
    sentVia: "telegram" | null;
    suggestConnectTelegram: boolean;
    message: string;
  }> {
    const trimmed = String(email ?? "").trim();
    if (!trimmed) throw new BadRequestException("Email or username required");

    const account = await this.findUserByLoginRaw(trimmed);
    if (!account) {
      return {
        sentVia: null,
        suggestConnectTelegram: false,
        message: "Если аккаунт с таким email существует, код отправлен в Telegram.",
      };
    }

    const normalized = account.email.toLowerCase();

    const latest = await this.prisma.passwordResetCode.findFirst({
      where: { email: normalized },
      orderBy: { createdAt: "desc" },
    });
    if (latest && Date.now() - latest.createdAt.getTime() < RESET_REQUEST_COOLDOWN_MS) {
      return {
        sentVia: account.telegramChatId ? "telegram" : null,
        suggestConnectTelegram: !account.telegramChatId,
        message: "Код уже отправлен. Подождите минуту перед повторным запросом.",
      };
    }

    const code = randomBytes(3).readUIntBE(0, 3) % 1_000_000;
    const codeStr = code.toString().padStart(RESET_CODE_LENGTH, "0");
    const expiresAt = new Date(Date.now() + RESET_CODE_TTL_MINUTES * 60 * 1000);

    await this.prisma.passwordResetCode.deleteMany({ where: { email: normalized } });
    await this.prisma.passwordResetCode.create({
      data: { email: normalized, code: codeStr, expiresAt },
    });

    if (account.telegramChatId) {
      try {
        await this.integrations.sendMessageToChat(
          account.telegramChatId,
          `Код для скидання пароля CRM: ${codeStr}\nДіє ${RESET_CODE_TTL_MINUTES} хв.`,
        );
        return {
          sentVia: "telegram",
          suggestConnectTelegram: false,
          message: "Код надіслано в Telegram.",
        };
      } catch {
        return {
          sentVia: null,
          suggestConnectTelegram: true,
          message: "Не вдалося надіслати код у Telegram. Підключіть Telegram у налаштуваннях CRM.",
        };
      }
    }

    return {
      sentVia: null,
      suggestConnectTelegram: true,
      message:
        "До цього акаунта не прив'язано Telegram. Підключіть Telegram у налаштуваннях CRM (увійдіть за допомогою колеги або адміністратора), щоб отримувати коди для скидання пароля.",
    };
  }

  /** Confirm password reset with code and set new password. Returns auth token. */
  async confirmPasswordReset(
    email: string,
    code: string,
    newPassword: string,
  ): Promise<AuthResponse> {
    const trimmed = String(email ?? "").trim();
    if (!trimmed || !code?.trim() || !newPassword || newPassword.length < 6) {
      throw new BadRequestException("Email or username, code and new password (min 6 chars) required");
    }

    const account = await this.findUserByLoginRaw(trimmed);
    if (!account) {
      throw new UnauthorizedException("Недійсний або застарілий код");
    }
    const normalized = account.email.toLowerCase();

    const row = await this.prisma.passwordResetCode.findFirst({
      where: { email: normalized },
      orderBy: { createdAt: "desc" },
    });
    if (!row) throw new UnauthorizedException("Недійсний або застарілий код");
    if (row.expiresAt < new Date()) {
      await this.prisma.passwordResetCode.deleteMany({ where: { email: normalized } });
      throw new UnauthorizedException("Код прострочено. Запитайте новий.");
    }
    if (row.code !== code.trim()) {
      if (row.attempts + 1 >= RESET_ATTEMPT_LIMIT) {
        await this.prisma.passwordResetCode.deleteMany({ where: { email: normalized } });
      } else {
        await this.prisma.passwordResetCode.update({
          where: { id: row.id },
          data: { attempts: row.attempts + 1 },
        });
      }
      throw new UnauthorizedException("Недійсний або застарілий код");
    }

    if (!account.isActive) {
      throw new UnauthorizedException("User is inactive");
    }

    await this.prisma.passwordResetCode.deleteMany({ where: { email: normalized } });
    await this.prisma.user.update({
      where: { id: account.id },
      data: { passwordHash: hashPassword(newPassword) },
    });

    return this.buildAuthResponse(account);
  }

  /** Login with Telegram Login Widget data. User must have telegramUserId linked. */
  async loginWithTelegram(data: {
    id: number;
    auth_date: number;
    hash: string;
    [key: string]: unknown;
  }): Promise<AuthResponse> {
    const botToken = (await this.settings.getTelegramSecrets()).botToken;
    if (!botToken) throw new BadRequestException("Telegram login not configured");

    if (!isTelegramAuthDateValid(data.auth_date)) {
      throw new UnauthorizedException("Срок действия данных истёк. Войдите снова через Telegram.");
    }

    const ok = verifyTelegramLoginHash(data, botToken);
    if (!ok) throw new UnauthorizedException("Invalid Telegram data");

    const user = await this.prisma.user.findUnique({
      where: { telegramUserId: String(data.id) },
    });
    if (!user) {
      throw new UnauthorizedException(
        "Этот аккаунт Telegram не привязан к пользователю CRM. Подключите Telegram в настройках (войдите по email и паролю).",
      );
    }
    if (!user.isActive) {
      throw new UnauthorizedException("User is inactive");
    }

    return this.buildAuthResponse(user);
  }

  /** Public config for Telegram Login Widget (bot username). */
  async getTelegramWidgetConfig(): Promise<{ botUsername: string | null }> {
    const { botToken } = await this.settings.getTelegramSecrets();
    if (!botToken) return { botUsername: null };
    const res = await fetch(`https://api.telegram.org/bot${botToken}/getMe`).catch(() => null);
    if (!res?.ok) return { botUsername: null };
    const data = (await res.json()) as { result?: { username?: string } };
    const username = data.result?.username ?? null;
    return { botUsername: username };
  }

  /** Create a one-time token for linking Telegram to current user (call when logged in). */
  async requestTelegramLink(userId: string): Promise<{ token: string; botUsername: string }> {
    const botToken = (await this.settings.getTelegramSecrets()).botToken;
    if (!botToken) throw new BadRequestException("Telegram not configured");

    const token = randomBytes(24).toString("hex");
    const expiresAt = new Date(Date.now() + TELEGRAM_LINK_TOKEN_TTL_MINUTES * 60 * 1000);
    await this.prisma.userTelegramLinkToken.deleteMany({ where: { userId } });
    await this.prisma.userTelegramLinkToken.create({
      data: { token, userId, expiresAt },
    });

    const botInfoRes = await fetch(`https://api.telegram.org/bot${botToken}/getMe`).catch(() => null);
    const botUsernameRes =
      botInfoRes && botInfoRes.ok
        ? ((await botInfoRes.json()) as { result?: { username?: string } }).result?.username
        : null;

    return {
      token,
      botUsername: botUsernameRes ? `@${botUsernameRes}` : "бот",
    };
  }

  /** Confirm Telegram link (called from bot when user sends /link TOKEN). */
  async confirmTelegramLink(
    token: string,
    telegramUserId: string,
    telegramChatId: string,
  ): Promise<{ email: string }> {
    const row = await this.prisma.userTelegramLinkToken.findUnique({
      where: { token: token.trim() },
    });
    if (!row || row.expiresAt < new Date()) {
      throw new UnauthorizedException("Неверная или просроченная ссылка. Запросите новую в настройках CRM.");
    }

    let user;
    try {
      user = await this.prisma.user.update({
        where: { id: row.userId },
        data: { telegramUserId, telegramChatId },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new ConflictException(
          "Этот Telegram уже привязан к другому пользователю CRM. Отключите его в предыдущем аккаунте или обратитесь к администратору.",
        );
      }
      throw error;
    }
    await this.prisma.userTelegramLinkToken.deleteMany({ where: { userId: row.userId } });

    return { email: user.email };
  }

  /** Resolve CRM user by full email or by username (case-insensitive). */
  private async findUserByLoginRaw(raw: string): Promise<User | null> {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.includes("@")) {
      return this.prisma.user.findUnique({ where: { email: trimmed.toLowerCase() } });
    }
    return this.prisma.user.findUnique({ where: { username: normalizeUsername(trimmed) } });
  }

  private buildAuthResponse(user: User): AuthResponse {
    const token = signJwt(
      {
        sub: user.id,
        email: user.email,
        role: user.role,
        fullName: user.fullName,
      },
      this.getJwtSecret(),
      { expiresInSeconds: 60 * 60 * 12 },
    );

    return {
      token,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        role: user.role,
      },
    };
  }

  private getJwtSecret(): string {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new Error("JWT_SECRET is not set");
    return secret;
  }
}
