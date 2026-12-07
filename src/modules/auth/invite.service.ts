import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Request } from 'express';
import { recordAudit } from '../../shared/audit/audit-context';
import { AppException } from '../../shared/errors/app.exception';
import { isAtLeast18 } from './age';
import { AuthRepository, type PendingInvite } from './auth.repository';
import type { AcceptInviteInput, AcceptInviteResult, InvitePreview } from './dto/auth.dto';
import { IdentifierRateLimiter } from './identifier-rate-limiter';
import { PasswordService } from './password.service';
import { TokenService } from './token.service';

const UNDERAGE_MESSAGE = 'É necessário ter 18 anos ou mais para se cadastrar';
const GENERIC_INVITE_TOKEN_ERROR = 'Convite inválido ou expirado';

/** How long the link in an invitation e-mail stays valid. A resend issues a fresh one. */
export const INVITE_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Membership invitations (B-15): minting/reissuing the single-use invite
 * token, previewing what a link opens, and accepting it (the only path from
 * `invited` to `active`). Extracted from AuthService so OrgsService can depend
 * on just this (plus password-reset) rather than the whole AuthService. The
 * token issuing/reissuing are the two methods OrgsService calls; preview and
 * accept back the public `/auth/invite/*` routes. Behaviour unchanged.
 */
@Injectable()
export class InviteService {
  constructor(
    private readonly repo: AuthRepository,
    private readonly password: PasswordService,
    private readonly token: TokenService,
    private readonly limiter: IdentifierRateLimiter,
  ) {}

  /**
   * Issue the single-use token of an invite (ORB-M2-03) and return it raw, for
   * the caller to put in the invitation e-mail — only its hash is stored. Any
   * earlier token of the same membership stops working (resend).
   */
  async issueInviteToken(membershipId: string, organizationId: string): Promise<string> {
    const rawToken = randomBytes(32).toString('base64url');
    await this.repo.replaceInviteToken({
      organizationId,
      membershipId,
      tokenHash: this.token.hashToken(rawToken),
      expiresAt: new Date(Date.now() + INVITE_TOKEN_TTL_MS),
    });
    return rawToken;
  }

  /**
   * Resend: same as `issueInviteToken`, but it mails the invitee again, so it
   * shares the per-e-mail budget of the other flows that do (`forgot`).
   */
  async reissueInviteToken(
    membershipId: string,
    organizationId: string,
    email: string,
  ): Promise<string> {
    await this.limiter.enforce('forgot', email.toLowerCase().trim());
    return this.issueInviteToken(membershipId, organizationId);
  }

  /** What the invite link opens: org, role and which form the invitee fills (no auth). */
  async previewInvite(rawToken: string): Promise<InvitePreview> {
    const invite = await this.findInviteOrThrow(rawToken);
    return {
      organizationName: invite.organizationName,
      role: invite.role,
      email: invite.email,
      accountExists: await this.inviteAccountExists(invite),
      birthdateRequired: invite.birthdate === null,
    };
  }

  /**
   * Accept an invite (explicit consent — the only path from `invited` to
   * `active`). A token is not an account takeover: an account that already
   * exists proves it is the invitee with its CURRENT password, and keeps it.
   * Only an account created by the invite picks its password here. Either way
   * a missing birthdate is collected and the 18+ rule enforced (§1.4).
   */
  async acceptInvite(dto: AcceptInviteInput, req: Request): Promise<AcceptInviteResult> {
    const invite = await this.findInviteOrThrow(dto.token);
    const accountExists = await this.inviteAccountExists(invite);

    const birthdate = invite.birthdate === null ? dto.birthdate : undefined;
    if (invite.birthdate === null) {
      if (!birthdate) {
        throw AppException.validation('Dados inválidos', {
          birthdate: 'Data de nascimento obrigatória',
        });
      }
      if (!isAtLeast18(birthdate)) {
        throw AppException.validation(UNDERAGE_MESSAGE, { birthdate: UNDERAGE_MESSAGE });
      }
    }

    let passwordHash: string | undefined;
    if (accountExists) {
      if (!dto.currentPassword) {
        throw AppException.validation('Dados inválidos', {
          currentPassword: 'Informe a senha atual da sua conta',
        });
      }
      const email = invite.email.toLowerCase().trim();
      await this.limiter.enforce('invite', email);
      const ok = await this.password.verify(invite.passwordHash, dto.currentPassword);
      if (!ok) {
        throw AppException.validation('Dados inválidos', { currentPassword: 'Senha incorreta' });
      }
      await this.limiter.clear('invite', email);
    } else {
      if (!dto.password) {
        throw AppException.validation('Dados inválidos', { password: 'Senha obrigatória' });
      }
      passwordHash = await this.password.hash(dto.password);
    }

    const accepted = await this.repo.acceptInvite({
      tokenHash: this.token.hashToken(dto.token),
      membershipId: invite.membershipId,
      userId: invite.userId,
      passwordHash,
      birthdate,
    });
    if (!accepted) {
      throw AppException.validation(GENERIC_INVITE_TOKEN_ERROR, {
        token: GENERIC_INVITE_TOKEN_ERROR,
      });
    }

    recordAudit(req, {
      action: 'org.invite_accepted',
      entity: 'memberships',
      entityId: invite.userId,
      before: { status: 'invited' },
      after: {
        status: 'active',
        organizationId: invite.organizationId,
        role: invite.role,
        accountCreated: !accountExists,
      },
    });

    return {
      message: 'Convite aceito. Entre com seu e-mail e senha.',
      email: invite.email,
      organizationName: invite.organizationName,
    };
  }

  private async findInviteOrThrow(rawToken: string): Promise<PendingInvite> {
    const invite = await this.repo.findPendingInviteByTokenHash(this.token.hashToken(rawToken));
    if (!invite) {
      throw AppException.validation(GENERIC_INVITE_TOKEN_ERROR, {
        token: GENERIC_INVITE_TOKEN_ERROR,
      });
    }
    return invite;
  }

  /**
   * Whether the invited e-mail has an account of its own, beyond the invite:
   * one that signed up (signup always records a birthdate) or that is already
   * active in some organization. An account the invite created has neither
   * until it accepts.
   */
  private async inviteAccountExists(invite: PendingInvite): Promise<boolean> {
    if (invite.birthdate !== null) return true;
    const active = await this.repo.findActiveMemberships(invite.userId);
    return active.length > 0;
  }
}
