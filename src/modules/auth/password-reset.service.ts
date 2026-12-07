import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';
import type { Request } from 'express';
import { newId } from '../../infra/database/schema/_helpers';
import { recordAudit } from '../../shared/audit/audit-context';
import { AppException } from '../../shared/errors/app.exception';
import { NOTIFICATION_PORT, type NotificationPort } from '../../shared/ports/notification.port';
import { AuthRepository } from './auth.repository';
import type { ForgotPasswordDto, ResetPasswordDto } from './dto/auth.dto';
import { IdentifierRateLimiter } from './identifier-rate-limiter';
import { PasswordService } from './password.service';
import { TokenRevocationService } from './token-revocation.service';
import { TokenService } from './token.service';

const GENERIC_FORGOT_MESSAGE = 'Se o e-mail existir, enviaremos instruções de recuperação.';
const GENERIC_RESET_TOKEN_ERROR = 'Token inválido ou expirado';

/**
 * Password recovery (B-15): the anonymous `forgot` entry point, the
 * admin-triggered reset for a known member, the token-based reset itself, and
 * the shared token issuance/e-mail. Extracted from AuthService so OrgsService
 * (which only needs `triggerPasswordReset`) can depend on this alone instead
 * of the whole AuthService. Behaviour and messages are unchanged.
 */
@Injectable()
export class PasswordResetService {
  constructor(
    private readonly repo: AuthRepository,
    private readonly password: PasswordService,
    private readonly token: TokenService,
    private readonly revocation: TokenRevocationService,
    private readonly config: ConfigService,
    private readonly limiter: IdentifierRateLimiter,
    @Inject(NOTIFICATION_PORT) private readonly mail: NotificationPort,
  ) {}

  async forgotPassword(dto: ForgotPasswordDto): Promise<{ message: string }> {
    const email = dto.email.toLowerCase().trim();
    // Always throttle before the lookup so a 429 cannot leak account existence.
    await this.limiter.enforce('forgot', email);

    const user = await this.repo.findUserByEmail(email);
    // Never reveal whether the account exists.
    if (user && user.isActive) {
      await this.issuePasswordResetToken(user);
    }

    return { message: GENERIC_FORGOT_MESSAGE };
  }

  /**
   * Admin-triggered reset (ORB-M2-07, Tela 20 RN-04): same token/e-mail flow
   * as `forgotPassword`, for a member an owner/admin already identified via
   * the members list — no need to hide whether the account exists, unlike the
   * anonymous `forgotPassword` entry point. It shares that path's per-e-mail
   * limit: each call mails the user and voids their previous link, so an
   * unthrottled loop would flood any invited address and keep its owner from
   * ever finishing a recovery.
   */
  async triggerPasswordReset(userId: string): Promise<void> {
    const user = await this.repo.findUserById(userId);
    if (!user || !user.isActive) return;
    await this.limiter.enforce('forgot', user.email.toLowerCase().trim());
    await this.issuePasswordResetToken(user);
  }

  async resetPassword(dto: ResetPasswordDto, req: Request): Promise<{ message: string }> {
    const tokenHash = this.token.hashToken(dto.token);
    const invalidToken = () =>
      AppException.validation(GENERIC_RESET_TOKEN_ERROR, { token: GENERIC_RESET_TOKEN_ERROR });
    // A made-up token must not cost an argon2 hash (~64 MiB, tens of ms).
    if (!(await this.repo.isPasswordResetTokenUsable(tokenHash))) throw invalidToken();
    const passwordHash = await this.password.hash(dto.password);

    // Still atomic: a concurrent reset with the same token may have won.
    const userId = await this.repo.applyPasswordReset(tokenHash, passwordHash);
    if (!userId) throw invalidToken();

    // B-02: revoke access tokens already issued, not just the refresh family —
    // a stale access token would otherwise keep the session alive after a
    // password reset (e.g. an account recovered from compromise).
    await this.revocation.revokeUserTokens(userId);

    recordAudit(req, {
      action: 'auth.password_reset',
      entity: 'users',
      entityId: userId,
      before: null,
      after: { passwordChanged: true, sessionsRevoked: true },
    });

    return { message: 'Senha redefinida com sucesso.' };
  }

  private async issuePasswordResetToken(user: { id: string; email: string }): Promise<void> {
    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = this.token.hashToken(rawToken);
    const ttlMs = this.config.get<number>('auth.passwordResetTtlMs')!;
    const expiresAt = new Date(Date.now() + ttlMs);

    await this.repo.invalidateUnusedTokens(user.id);
    await this.repo.insertPasswordResetToken({
      id: newId(),
      userId: user.id,
      tokenHash,
      expiresAt,
    });

    const origin = this.config.get<string>('web.origin')!;
    // Must match the web route (`orbitplay-web/src/routes/reset-password.tsx`).
    const link = `${origin}/reset-password?token=${rawToken}`;
    await this.mail.sendEmail({
      to: user.email,
      subject: 'Recuperação de senha — OrbitPlay',
      text: [
        'Recebemos um pedido para redefinir sua senha.',
        '',
        `Abra o link (válido por tempo limitado): ${link}`,
        '',
        `Se preferir, use o token diretamente: ${rawToken}`,
        '',
        'Se você não solicitou isso, ignore este e-mail.',
      ].join('\n'),
    });
  }
}
