import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { randomBytes } from 'node:crypto';
import { omitEmail, recordAudit } from '../../shared/audit/audit-context';
import { AppException } from '../../shared/errors/app.exception';
import { NOTIFICATION_PORT, type NotificationPort } from '../../shared/ports/notification.port';
import { Role, type RoleValue } from '../../shared/auth/roles';
import type { Page } from '../../shared/pagination/pagination';
import { InviteService } from '../auth/invite.service';
import { PasswordResetService } from '../auth/password-reset.service';
import { ChatRealtimeService } from '../chat/chat.realtime';
import { PasswordService } from '../auth/password.service';
import { TokenRevocationService } from '../auth/token-revocation.service';
import type { OrganizationRow } from '../../infra/database/schema/organizations';
import type {
  ChangeRoleInput,
  ChangeStatusInput,
  InviteMemberInput,
  MemberListQuery,
  MemberView,
  OrgView,
  UpdateOrgInput,
} from './dto/org.dto';
import {
  canManageRole,
  InviteEmailUnavailableError,
  LastOwnerError,
  MemberAlreadyExistsError,
  OrgsRepository,
  OwnerOnlyError,
  PendingInviteError,
} from './orgs.repository';

/**
 * The route param is any case (`isUuid` and Postgres both accept upper-case
 * UUIDs) while the token's id is lower-case: a plain `===` let a caller act
 * on their own membership just by upper-casing it.
 */
function isSameUser(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

@Injectable()
export class OrgsService {
  constructor(
    private readonly repo: OrgsRepository,
    private readonly password: PasswordService,
    private readonly config: ConfigService,
    private readonly invites: InviteService,
    private readonly passwordReset: PasswordResetService,
    private readonly revocation: TokenRevocationService,
    @Inject(NOTIFICATION_PORT) private readonly mail: NotificationPort,
    private readonly chatRealtime: ChatRealtimeService,
  ) {}

  async getCurrent(organizationId: string): Promise<OrgView> {
    const org = await this.repo.findById(organizationId);
    if (!org) throw AppException.notFound('Organização não encontrada');
    return toOrgView(org);
  }

  /** ORB-M2-02 (Tela 20): owner/admin update the org's own name/slug. */
  async updateCurrent(organizationId: string, dto: UpdateOrgInput, req: Request): Promise<OrgView> {
    const before = await this.repo.findById(organizationId);
    if (!before) throw AppException.notFound('Organização não encontrada');

    if (dto.slug && dto.slug !== before.slug) {
      const clash = await this.repo.findBySlug(dto.slug);
      if (clash && clash.id !== organizationId) {
        throw AppException.conflict(`Já existe uma organização com o slug "${dto.slug}"`);
      }
    }

    const patch = {
      ...(dto.name !== undefined ? { name: dto.name } : {}),
      ...(dto.slug !== undefined ? { slug: dto.slug } : {}),
    };

    // Nothing to change (empty body): skip the write, an empty SET clause
    // would otherwise reach Postgres and fail.
    const updated =
      Object.keys(patch).length === 0 ? before : await this.repo.updateById(organizationId, patch);

    const beforeView = toOrgView(before);
    const afterView = toOrgView(updated);

    recordAudit(req, {
      action: 'org.updated',
      entity: 'organizations',
      entityId: organizationId,
      before: beforeView,
      after: afterView,
    });

    return afterView;
  }

  async listMembers(organizationId: string, query: MemberListQuery): Promise<Page<MemberView>> {
    const page = await this.repo.listMembers(organizationId, query);
    return {
      data: page.data.map((m) => ({
        userId: m.userId,
        email: m.email,
        displayName: m.displayName,
        role: m.role as MemberView['role'],
        status: m.status as MemberView['status'],
      })),
      nextCursor: page.nextCursor,
    };
  }

  /**
   * Members of the org among `userIds`, whatever their status. Lets other
   * modules (e.g. `access`) validate ids without reaching into `memberships`.
   */
  async findMembersByIds(organizationId: string, userIds: string[]): Promise<MemberView[]> {
    const rows = await this.repo.findMembersByUserIds(organizationId, userIds);
    return rows.map((m) => ({
      userId: m.userId,
      email: m.email,
      displayName: m.displayName,
      role: m.role as MemberView['role'],
      status: m.status as MemberView['status'],
    }));
  }

  /**
   * Invite a member (ORB-M2-03, Tela 20): creates the `invited` membership and
   * e-mails a single-use acceptance link (`/accept-invite?token=…`). No
   * password is set here — an account created by the invite picks its own
   * when accepting, so an admin never knows it (RN-04); an existing account
   * accepts with the password it already has.
   */
  async inviteMember(
    organizationId: string,
    callerRole: RoleValue,
    dto: InviteMemberInput,
    req: Request,
  ): Promise<MemberView> {
    if (dto.role === Role.OWNER && callerRole !== Role.OWNER) {
      throw AppException.forbidden('Somente owners podem convidar owners');
    }

    const org = await this.repo.findById(organizationId);
    if (!org) throw AppException.notFound('Organização não encontrada');

    const email = dto.email.toLowerCase().trim();
    const displayName = dto.displayName ?? email;

    const passwordHash = await this.password.hash(randomBytes(32).toString('base64url'));

    let invited;
    try {
      invited = await this.repo.createInvitedMember({
        organizationId,
        email,
        displayName,
        role: dto.role,
        passwordHash,
      });
    } catch (err) {
      if (err instanceof MemberAlreadyExistsError || err instanceof InviteEmailUnavailableError) {
        throw AppException.conflict(err.message);
      }
      throw err;
    }

    const { membershipId, ...created } = invited;

    recordAudit(req, {
      action: 'org.member_invited',
      entity: 'memberships',
      entityId: created.userId,
      before: null,
      after: omitEmail(created),
    });

    const rawToken = await this.invites.issueInviteToken(membershipId, organizationId);
    await this.sendInviteEmail(created.email, org.name, rawToken);

    return created;
  }

  /**
   * Resend an invitation (Tela 20): a fresh acceptance link, the previous one
   * stops working. Only for a membership still `invited` — also how invites
   * created before explicit acceptance existed (with no token) recover. Same
   * role hierarchy as the other member actions.
   */
  async resendInvite(
    organizationId: string,
    callerRole: RoleValue,
    targetUserId: string,
    req: Request,
  ): Promise<{ message: string }> {
    const member = await this.repo.findMembership(organizationId, targetUserId);
    if (!member) throw AppException.notFound('Membro não encontrado');
    assertCanManage(callerRole, member.role);
    if (member.status !== 'invited') {
      throw AppException.conflict('Este membro não tem convite pendente');
    }

    const org = await this.repo.findById(organizationId);
    if (!org) throw AppException.notFound('Organização não encontrada');

    const rawToken = await this.invites.reissueInviteToken(
      member.membershipId,
      organizationId,
      member.email,
    );
    await this.sendInviteEmail(member.email, org.name, rawToken);

    recordAudit(req, {
      action: 'org.member_invite_resent',
      entity: 'memberships',
      entityId: member.userId,
      before: null,
      after: null,
    });

    return { message: 'Convite reenviado.' };
  }

  private async sendInviteEmail(to: string, orgName: string, rawToken: string): Promise<void> {
    const origin = this.config.get<string>('web.origin')!;
    // Must match the web route (`orbitplay-web/src/routes/accept-invite.tsx`).
    const link = `${origin}/accept-invite?token=${rawToken}`;
    await this.mail.sendEmail({
      to,
      subject: `Convite para ${orgName} — OrbitPlay`,
      text: [
        `Você foi convidado para a organização ${orgName} no OrbitPlay.`,
        '',
        `Para aceitar, abra o link (válido por 7 dias): ${link}`,
        '',
        'Se você não esperava este convite, ignore este e-mail.',
      ].join('\n'),
    });
  }

  /**
   * Change a member's role (ORB-M2-04, Tela 20). Owner-only: RN-01 reserves the
   * members area for the Owner, and "Admin com permissão específica" describes a
   * permission system the project does not have (see DECISIONS.md §3).
   *
   * Demoting the last active owner is refused with 409 (RN-03); the check and
   * the write share one transaction in the repository.
   */
  async changeMemberRole(
    organizationId: string,
    targetUserId: string,
    dto: ChangeRoleInput,
    req: Request,
  ): Promise<MemberView> {
    let result;
    try {
      result = await this.repo.changeMemberRole({
        organizationId,
        userId: targetUserId,
        role: dto.role,
      });
    } catch (err) {
      if (err instanceof LastOwnerError) {
        throw AppException.conflict(err.message);
      }
      throw err;
    }

    if (!result) throw AppException.notFound('Membro não encontrado');

    // B-02: the role lives in the access token (RN-03). Revoke the member's
    // tokens so an old one can no longer assert the old role — they get a new
    // token with the new role on their next refresh/login.
    await this.revocation.revokeUserTokens(targetUserId);

    const view: MemberView = {
      userId: result.member.userId,
      email: result.member.email,
      displayName: result.member.displayName,
      role: result.member.role,
      status: result.member.status as MemberView['status'],
    };

    recordAudit(req, {
      action: 'org.member_role_changed',
      entity: 'memberships',
      entityId: view.userId,
      before: { role: result.previousRole },
      after: { role: view.role },
    });

    return view;
  }

  /**
   * Change a member's status (ORB-M2-05, Tela 20). Owner/admin. Guards
   * beyond the schema's active/disabled/invited range:
   *  - a caller can never change their OWN status (no accidental
   *    self-lockout, and never a way to dodge the last-owner rule below by
   *    disabling yourself);
   *  - role hierarchy: an admin acts on admins, studio members and players;
   *    only an owner acts on an owner (403);
   *  - RN-03/RN-06: disabling the org's last active owner is refused with
   *    409 — same transactional guard as changeMemberRole, in the
   *    repository.
   */
  async changeMemberStatus(
    organizationId: string,
    callerUserId: string,
    callerRole: RoleValue,
    targetUserId: string,
    dto: ChangeStatusInput,
    req: Request,
  ): Promise<MemberView> {
    if (isSameUser(targetUserId, callerUserId)) {
      throw AppException.forbidden('Você não pode alterar o status da sua própria membership');
    }

    let result;
    try {
      result = await this.repo.changeMemberStatus({
        organizationId,
        userId: targetUserId,
        status: dto.status,
        callerRole,
      });
    } catch (err) {
      if (err instanceof OwnerOnlyError) throw AppException.forbidden(err.message);
      if (err instanceof LastOwnerError || err instanceof PendingInviteError) {
        throw AppException.conflict(err.message);
      }
      throw err;
    }

    if (!result) throw AppException.notFound('Membro não encontrado');

    // B-02: disabling a member must drop them at once — kill the access tokens
    // they already hold, not just the refresh family. Re-activating needs no
    // revocation (a disabled member had no live token to invalidate).
    if (dto.status === 'disabled') {
      await this.revocation.revokeUserTokens(targetUserId);
    }

    const view: MemberView = {
      userId: result.member.userId,
      email: result.member.email,
      displayName: result.member.displayName,
      role: result.member.role,
      status: result.member.status as MemberView['status'],
    };

    if (view.status !== 'active') {
      await this.chatRealtime.disconnectMember(organizationId, view.userId);
    }

    recordAudit(req, {
      action: 'org.member_status_changed',
      entity: 'memberships',
      entityId: view.userId,
      before: { status: result.previousStatus },
      after: { status: view.status },
    });

    return view;
  }

  /**
   * Remove a member (ORB-M2-06, Tela 20). Owner/admin — same area as
   * status/invite — under the role hierarchy: an admin removes admins, studio
   * members and players (and cancels their invites); only an owner removes an
   * owner (403 otherwise).
   *
   * RN-06: always a logical deactivation, never a physical delete; RN-03:
   * refuses to remove the last active owner with 409 — with the hierarchy and
   * the self-removal guard that is now a defensive check (it fires only for an
   * owner whose own membership stopped being active after their token was
   * issued), kept in the same transaction as the write. Self-removal is
   * refused regardless of role (no accidental self-lockout).
   */
  async removeMember(
    organizationId: string,
    callerUserId: string,
    callerRole: RoleValue,
    targetUserId: string,
    req: Request,
  ): Promise<void> {
    if (isSameUser(targetUserId, callerUserId)) {
      throw AppException.forbidden('Você não pode remover sua própria membership');
    }

    let result;
    try {
      result = await this.repo.removeMember(organizationId, targetUserId, callerRole);
    } catch (err) {
      if (err instanceof OwnerOnlyError) throw AppException.forbidden(err.message);
      if (err instanceof LastOwnerError) {
        throw AppException.conflict(err.message);
      }
      throw err;
    }

    if (!result) throw AppException.notFound('Membro não encontrado');

    // B-02: a removed member keeps a valid access token until it expires —
    // revoke it so the removal takes effect immediately, not minutes later.
    await this.revocation.revokeUserTokens(targetUserId);
    await this.chatRealtime.disconnectMember(organizationId, targetUserId);

    recordAudit(req, {
      action: 'org.member_removed',
      entity: 'memberships',
      entityId: targetUserId,
      before: { status: result.previousStatus },
      after: { status: 'disabled', deletedAt: true },
    });
  }

  /**
   * Trigger a password reset e-mail for a member (ORB-M2-07, Tela 20 RN-04).
   * Owner/admin never sets or sees the password — only dispatches the same
   * recovery flow as the self-service "Esqueci minha senha". Same role
   * hierarchy as the other member actions. A pending invite is answered with
   * 409: recovering a password never accepts an invite — that's "Reenviar
   * convite" (`resendInvite`).
   */
  async triggerMemberPasswordReset(
    organizationId: string,
    callerRole: RoleValue,
    targetUserId: string,
    req: Request,
  ): Promise<{ message: string }> {
    const member = await this.repo.findMembership(organizationId, targetUserId);
    if (!member) throw AppException.notFound('Membro não encontrado');
    assertCanManage(callerRole, member.role);
    if (member.status === 'invited') {
      throw AppException.conflict(
        'Convite pendente: use "Reenviar convite" em vez de redefinir a senha',
      );
    }

    await this.passwordReset.triggerPasswordReset(targetUserId);

    recordAudit(req, {
      action: 'org.member_password_reset_triggered',
      entity: 'users',
      entityId: targetUserId,
      before: null,
      after: null,
    });

    return { message: 'E-mail de redefinição enviado.' };
  }
}

/** Role hierarchy for member actions: only an owner acts on an owner (403 otherwise). */
function assertCanManage(callerRole: RoleValue, targetRole: string): void {
  if (!canManageRole(callerRole, targetRole)) {
    throw AppException.forbidden(new OwnerOnlyError().message);
  }
}

function toOrgView(org: OrganizationRow): OrgView {
  return {
    id: org.id,
    name: org.name,
    slug: org.slug,
    createdAt: org.createdAt.toISOString(),
  };
}
