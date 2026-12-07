import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../../infra/redis/redis.module';
import { newId } from '../../infra/database/schema/_helpers';
import type {
  NewRefreshTokenRow,
  RefreshTokenRow,
} from '../../infra/database/schema/refresh-tokens';
import { recordAudit, type AuditEntryDraft } from '../../shared/audit/audit-context';
import { AppException } from '../../shared/errors/app.exception';
import type { AuthUser, RoleValue } from '../../shared/auth/roles';
import { slugify } from '../../shared/util/slugify';
import { isAtLeast18 } from './age';
import {
  loginBackoffPair,
  loginBackoffSeconds,
  loginFailuresKey,
  loginWaitKey,
  type LoginBackoffConfig,
} from './login-backoff';
import type {
  AcceptInviteInput,
  AcceptInviteResult,
  AuthUserView,
  ForgotPasswordDto,
  InvitePreview,
  LoginDto,
  LoginResponse,
  LoginResult,
  ResetPasswordDto,
  SignupAvailability,
  SignupPlayerInput,
  SignupStudioInput,
} from './dto/auth.dto';
import { IdentifierRateLimiter } from './identifier-rate-limiter';
import { InviteService } from './invite.service';
import { PasswordResetService } from './password-reset.service';
import {
  AuthRepository,
  EmailAlreadyTakenError,
  type CreatedAccount,
  type SignupRole,
} from './auth.repository';
import { PasswordService } from './password.service';
import { TokenService } from './token.service';

const REFRESH_COOKIE = 'refresh_token';
const GENERIC_LOGIN_ERROR = 'Credenciais inválidas';
const UNDERAGE_MESSAGE = 'É necessário ter 18 anos ou mais para se cadastrar';
const EMAIL_TAKEN_MESSAGE = 'E-mail já cadastrado';

/**
 * What distinguishes one signup path from the other: the role, how the
 * organization is named and slugged (given the freshly minted org id) and the
 * audit record to write. The shared `signup` flow takes care of the rest.
 */
interface SignupSpec {
  role: SignupRole;
  organizationName: (organizationId: string) => string;
  organizationSlug: (organizationId: string) => string;
  audit: (created: CreatedAccount) => AuditEntryDraft;
}
/** Same text the old per-e-mail limit used — said alike for unknown e-mails (RN-02). */
const LOGIN_BACKOFF_MESSAGE = 'Muitas tentativas para esta conta. Tente novamente em instantes.';

/** Re-exported for the auth spec; the canonical definition lives in InviteService. */
export { INVITE_TOKEN_TTL_MS } from './invite.service';

/**
 * How long a refresh token that was just ROTATED still opens a session. Two
 * tabs refreshing at once — or a reload while `/auth/refresh` is in flight,
 * where the server rotated but the browser never stored the new cookie —
 * present the previous token right after it was consumed; inside this window
 * that is not treated as theft. Revocations other than rotation (logout,
 * password reset, reuse detection) get no grace. Past the window, reuse still
 * revokes the whole family — every sibling minted in the window included.
 */
export const REFRESH_REUSE_GRACE_MS = 30_000;

/** Revoked by rotation (not logout/reset/reuse detection) and still inside the grace window. */
function isWithinReuseGrace(row: RefreshTokenRow): boolean {
  return (
    row.revokedAt !== null &&
    row.replacedByTokenId !== null &&
    Date.now() - row.revokedAt.getTime() <= REFRESH_REUSE_GRACE_MS
  );
}

@Injectable()
export class AuthService {
  constructor(
    private readonly repo: AuthRepository,
    private readonly password: PasswordService,
    private readonly token: TokenService,
    private readonly config: ConfigService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly limiter: IdentifierRateLimiter,
    private readonly passwordReset: PasswordResetService,
    private readonly invite: InviteService,
  ) {}

  async login(dto: LoginDto, req: Request, res: Response): Promise<LoginResult> {
    const email = dto.email.toLowerCase().trim();
    // Backoff per (e-mail, IP), M-06: only failures count, so someone else's
    // wrong guesses from another IP never lock the owner out. Checked before
    // the lookup and counted on every generic 401 alike, so it behaves the
    // same whether the account exists or not (RN-02).
    const pair = loginBackoffPair(email, req.ip);
    await this.assertLoginNotDelayed(pair);

    const user = await this.repo.findUserByEmail(email);

    // Constant-ish time: for an unknown user, still spend an argon2 verify so
    // "unknown user" and "wrong password" are indistinguishable by timing.
    if (!user) {
      await this.password.verifyDummy(dto.password);
      throw await this.loginFailed(pair);
    }

    const passwordOk = await this.password.verify(user.passwordHash, dto.password);
    if (!passwordOk || !user.isActive) {
      throw await this.loginFailed(pair);
    }

    const memberships = await this.repo.findActiveMemberships(user.id);
    if (memberships.length === 0) {
      // No active org → same generic error; never leak the account exists.
      throw await this.loginFailed(pair);
    }

    // GAP-02: a user with more than one active membership (staff invited
    // into a second org, e.g.) can't be resolved by guessing — `role` still
    // never comes from the body, only *which* of the caller's own already-
    // active memberships supplies it does.
    let membership;
    if (dto.organizationId) {
      membership = memberships.find((m) => m.organizationId === dto.organizationId);
      if (!membership) {
        // Not a member of that org (or it doesn't exist) — same generic
        // error as bad credentials, never confirm/deny org membership.
        throw await this.loginFailed(pair);
      }
    } else if (memberships.length === 1) {
      membership = memberships[0];
    } else {
      await this.clearLoginFailures(pair);
      return {
        requiresOrganizationSelection: true,
        organizations: memberships.map((m) => ({
          organizationId: m.organizationId,
          organizationName: m.organizationName,
          role: m.roleKey,
        })),
      };
    }

    await this.clearLoginFailures(pair);

    return this.issueSession(
      {
        userId: user.id,
        email: user.email,
        displayName: user.displayName,
        organizationId: membership.organizationId,
        role: membership.roleKey,
      },
      req,
      res,
    );
  }

  async refresh(req: Request, res: Response): Promise<LoginResponse> {
    const raw = this.readRefreshCookie(req);
    if (!raw) throw AppException.unauthorized('Sessão ausente');

    try {
      await this.token.verifyRefreshToken(raw);
    } catch {
      this.clearRefreshCookie(res);
      throw AppException.unauthorized('Sessão inválida');
    }

    const stored = await this.repo.findRefreshTokenByHash(this.token.hashToken(raw));
    if (!stored) {
      this.clearRefreshCookie(res);
      throw AppException.unauthorized('Sessão inválida');
    }

    // Reuse detection: a token that was already rotated/revoked is being
    // presented again → revoke the whole family and force re-login. Except a
    // token rotated moments ago (REFRESH_REUSE_GRACE_MS): that is a second tab
    // or a reload that lost the race, not a stolen token.
    if (stored.revokedAt && !isWithinReuseGrace(stored)) {
      await this.repo.revokeFamily(stored.familyId);
      this.clearRefreshCookie(res);
      throw AppException.unauthorized('Sessão inválida');
    }

    if (stored.expiresAt.getTime() < Date.now()) {
      this.clearRefreshCookie(res);
      throw AppException.unauthorized('Sessão expirada');
    }

    const user = await this.repo.findUserById(stored.userId);
    if (!user || !user.isActive) {
      this.clearRefreshCookie(res);
      throw AppException.unauthorized('Sessão inválida');
    }
    // Must still be active in the SAME org the refresh token was issued for —
    // not just active in any org — otherwise a user removed from org A could
    // rotate into a JWT for org A carrying their role in unrelated org B.
    const membership = await this.repo.findActiveMembershipForOrg(user.id, stored.organizationId);
    if (!membership) {
      this.clearRefreshCookie(res);
      throw AppException.unauthorized('Sessão inválida');
    }

    // Rotate within the same family. The revoke-and-insert happens atomically
    // in one transaction so two concurrent requests presenting the same
    // token can't both consume it (see rotateRefreshToken).
    const next = await this.token.createRefreshToken({
      userId: user.id,
      organizationId: stored.organizationId,
      familyId: stored.familyId,
    });
    const nextRow = {
      id: next.tokenId,
      userId: user.id,
      organizationId: stored.organizationId,
      familyId: next.familyId,
      tokenHash: next.tokenHash,
      expiresAt: next.expiresAt,
      ip: req.ip ?? null,
      userAgent: req.headers['user-agent'] ?? null,
    };
    const issued = stored.revokedAt
      ? // Inside the grace window: the winner keeps its token, this request
        // gets a sibling in the same family — never a reset of the family.
        await this.repo.insertRefreshTokenIfFamilyActive(nextRow)
      : await this.rotateOrJoinWinner(stored.id, nextRow);
    if (!issued) {
      // Reuse outside the grace window, or a family already revoked (logout,
      // password reset, reuse detection) — revoke what's left and force
      // re-login.
      await this.repo.revokeFamily(stored.familyId);
      this.clearRefreshCookie(res);
      throw AppException.unauthorized('Sessão inválida');
    }

    const accessToken = await this.token.signAccessToken({
      sub: user.id,
      org: stored.organizationId,
      role: membership.roleKey,
    });
    this.setRefreshCookie(res, next.token);

    return {
      accessToken,
      user: this.toAuthUserView({
        userId: user.id,
        email: user.email,
        displayName: user.displayName,
        organizationId: stored.organizationId,
        role: membership.roleKey,
      }),
    };
  }

  /**
   * Rotate `currentId` into `next`. When a concurrent request consumed the
   * token first (two tabs, one cookie), re-read it: if that request ROTATED
   * it, this one lost a race inside the grace window and gets a sibling
   * token; any other revocation (logout, reset) is reuse — `false`.
   */
  private async rotateOrJoinWinner(currentId: string, next: NewRefreshTokenRow): Promise<boolean> {
    if (await this.repo.rotateRefreshToken(currentId, next)) return true;
    const current = await this.repo.findRefreshTokenById(currentId);
    if (!current || !isWithinReuseGrace(current)) return false;
    return this.repo.insertRefreshTokenIfFamilyActive(next);
  }

  async logout(req: Request, res: Response): Promise<{ message: string }> {
    const raw = this.readRefreshCookie(req);
    if (raw) {
      const stored = await this.repo.findRefreshTokenByHash(this.token.hashToken(raw));
      if (stored) await this.repo.revokeFamily(stored.familyId);
    }
    this.clearRefreshCookie(res);
    return { message: 'Sessão encerrada' };
  }

  async me(user: AuthUser): Promise<AuthUserView> {
    const row = await this.repo.findUserById(user.userId);
    if (!row) throw AppException.unauthorized();
    return this.toAuthUserView({
      userId: row.id,
      email: row.email,
      displayName: row.displayName,
      organizationId: user.organizationId,
      role: user.role,
    });
  }

  /**
   * The password-recovery and invite flows live in their own cohesive services
   * now (B-15). AuthService keeps thin delegations for the routes the
   * AuthController exposes, so the HTTP surface is unchanged; OrgsService
   * depends on PasswordResetService / InviteService directly.
   */
  forgotPassword(dto: ForgotPasswordDto): Promise<{ message: string }> {
    return this.passwordReset.forgotPassword(dto);
  }

  triggerPasswordReset(userId: string): Promise<void> {
    return this.passwordReset.triggerPasswordReset(userId);
  }

  resetPassword(dto: ResetPasswordDto, req: Request): Promise<{ message: string }> {
    return this.passwordReset.resetPassword(dto, req);
  }

  issueInviteToken(membershipId: string, organizationId: string): Promise<string> {
    return this.invite.issueInviteToken(membershipId, organizationId);
  }

  reissueInviteToken(membershipId: string, organizationId: string, email: string): Promise<string> {
    return this.invite.reissueInviteToken(membershipId, organizationId, email);
  }

  previewInvite(rawToken: string): Promise<InvitePreview> {
    return this.invite.previewInvite(rawToken);
  }

  acceptInvite(dto: AcceptInviteInput, req: Request): Promise<AcceptInviteResult> {
    return this.invite.acceptInvite(dto, req);
  }

  /**
   * Studio onboarding (ORB-M1-02 / DECISIONS.md §1.1): create user + org +
   * owner membership in one transaction, then open a session (same shape as
   * login). Age 18+ is enforced server-side (§1.4). The organization is the
   * one the signup form names.
   */
  async signupStudio(dto: SignupStudioInput, req: Request, res: Response): Promise<LoginResponse> {
    const organizationName = dto.organizationName.trim();
    return this.signup(
      dto,
      {
        role: 'owner',
        organizationName: () => organizationName,
        organizationSlug: (orgId) => slugifyOrgName(dto.organizationName, orgId),
        audit: (created) => ({
          action: 'auth.signup_studio',
          entity: 'organizations',
          entityId: created.organizationId,
          before: null,
          after: {
            userId: created.userId,
            organizationName: created.organizationName,
            role: created.role,
          },
        }),
      },
      req,
      res,
    );
  }

  /**
   * Player onboarding (ORB-M1-03): create user + personal org + player
   * membership in one transaction, then open a session. Age 18+ is enforced
   * server-side (DECISIONS.md §1.4). Role in the token is `player` (not owner)
   * and the org is a personal one named after the player.
   */
  async signupPlayer(dto: SignupPlayerInput, req: Request, res: Response): Promise<LoginResponse> {
    const displayName = dto.displayName.trim();
    return this.signup(
      dto,
      {
        role: 'player',
        organizationName: () => `Conta de ${displayName}`,
        organizationSlug: (orgId) => `player-${orgId.replace(/-/g, '')}`,
        audit: (created) => ({
          action: 'auth.signup_player',
          entity: 'users',
          entityId: created.userId,
          before: null,
          after: {
            userId: created.userId,
            organizationId: created.organizationId,
            organizationName: created.organizationName,
            role: created.role,
          },
        }),
      },
      req,
      res,
    );
  }

  /**
   * Shared signup flow for both onboarding paths. The two differ only in the
   * role, how the organization is named/slugged and the audit record — all
   * supplied by `spec`. Everything else (age gate, password hashing, id
   * minting, the create transaction, EmailAlreadyTaken → 409 mapping and the
   * issued session) is identical, so it lives here once.
   */
  private async signup(
    dto: SignupStudioInput | SignupPlayerInput,
    spec: SignupSpec,
    req: Request,
    res: Response,
  ): Promise<LoginResponse> {
    if (!isAtLeast18(dto.birthdate)) {
      throw AppException.validation(UNDERAGE_MESSAGE, { birthdate: UNDERAGE_MESSAGE });
    }

    const email = dto.email.toLowerCase().trim();
    const displayName = dto.displayName.trim();
    const passwordHash = await this.password.hash(dto.password);
    const userId = newId();
    const organizationId = newId();

    let created;
    try {
      created = await this.repo.createAccount({
        userId,
        email,
        passwordHash,
        displayName,
        birthdate: dto.birthdate,
        organizationId,
        organizationName: spec.organizationName(organizationId),
        organizationSlug: spec.organizationSlug(organizationId),
        role: spec.role,
      });
    } catch (err) {
      if (err instanceof EmailAlreadyTakenError) {
        throw AppException.conflict(EMAIL_TAKEN_MESSAGE);
      }
      throw err;
    }

    recordAudit(req, spec.audit(created));

    return this.issueSession(
      {
        userId: created.userId,
        email: created.email,
        displayName: created.displayName,
        organizationId: created.organizationId,
        role: created.role,
      },
      req,
      res,
    );
  }

  /**
   * Sparse email-availability check for signup forms (ORB-M1-04).
   * Returns only `{ available }` — rate limits (IP + email) contain enumeration.
   */
  async checkSignupAvailability(rawEmail: string): Promise<SignupAvailability> {
    const email = rawEmail.toLowerCase().trim();
    await this.limiter.enforce('availability', email);
    const taken = await this.repo.emailExists(email);
    return { available: !taken };
  }

  // --- helpers ---

  private async issueSession(
    principal: {
      userId: string;
      email: string;
      displayName: string;
      organizationId: string;
      role: RoleValue;
    },
    req: Request,
    res: Response,
  ): Promise<LoginResponse> {
    const accessToken = await this.token.signAccessToken({
      sub: principal.userId,
      org: principal.organizationId,
      role: principal.role,
    });
    const refresh = await this.token.createRefreshToken({
      userId: principal.userId,
      organizationId: principal.organizationId,
    });
    await this.repo.insertRefreshToken({
      id: refresh.tokenId,
      userId: principal.userId,
      organizationId: principal.organizationId,
      familyId: refresh.familyId,
      tokenHash: refresh.tokenHash,
      expiresAt: refresh.expiresAt,
      ip: req.ip ?? null,
      userAgent: req.headers['user-agent'] ?? null,
    });
    this.setRefreshCookie(res, refresh.token);
    return { accessToken, user: this.toAuthUserView(principal) };
  }

  private toAuthUserView(principal: {
    userId: string;
    email: string;
    displayName: string;
    organizationId: string;
    role: RoleValue;
  }): AuthUserView {
    return {
      id: principal.userId,
      email: principal.email,
      displayName: principal.displayName,
      organizationId: principal.organizationId,
      role: principal.role,
    };
  }

  private readRefreshCookie(req: Request): string | undefined {
    const cookies = (req as Request & { cookies?: Record<string, string> }).cookies;
    return cookies?.[REFRESH_COOKIE];
  }

  private setRefreshCookie(res: Response, token: string): void {
    res.cookie(REFRESH_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: this.config.get<boolean>('isProduction') ?? false,
      path: '/',
      maxAge: this.config.get<number>('jwt.refreshTtlMs'),
    });
  }

  private clearRefreshCookie(res: Response): void {
    res.clearCookie(REFRESH_COOKIE, { path: '/' });
  }

  /** 429 + Retry-After while the pair is waiting out its backoff; nothing is counted. */
  private async assertLoginNotDelayed(pair: string): Promise<void> {
    const waitMs = await this.redis.pttl(loginWaitKey(pair));
    if (waitMs > 0) {
      throw AppException.tooManyRequests(LOGIN_BACKOFF_MESSAGE, waitMs / 1000);
    }
  }

  /**
   * Counts a failed login of the pair (only ever after the credentials were
   * checked) and, from the threshold on, makes it wait — longer each time.
   * Returns the generic 401 for the caller to throw.
   */
  private async loginFailed(pair: string): Promise<AppException> {
    const backoff = this.config.get<LoginBackoffConfig>('loginBackoff')!;
    const failuresKey = loginFailuresKey(pair);
    const failures = await this.redis.incr(failuresKey);
    // Re-armed on every failure: the count resets a window after the LAST one.
    await this.redis.expire(failuresKey, backoff.windowSeconds);
    const waitSeconds = loginBackoffSeconds(failures, backoff);
    if (waitSeconds > 0) await this.redis.set(loginWaitKey(pair), '1', 'EX', waitSeconds);
    return AppException.unauthorized(GENERIC_LOGIN_ERROR);
  }

  /** A successful login clears its own pair only — other IPs keep their count. */
  private async clearLoginFailures(pair: string): Promise<void> {
    await this.redis.del(loginFailuresKey(pair), loginWaitKey(pair));
  }
}

/** Org slug from name; symbols-only names fall back to studio-<id>. */
function slugifyOrgName(name: string, organizationId: string): string {
  const slug = slugify(name);
  if (slug.length > 0) return slug;
  return `studio-${organizationId.replace(/-/g, '').slice(0, 8)}`;
}
