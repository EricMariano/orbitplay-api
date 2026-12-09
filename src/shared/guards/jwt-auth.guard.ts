import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { AppException } from '../errors/app.exception';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { JWT_ALGORITHM, type AccessTokenPayload } from '../auth/jwt-payload';
import type { AuthUser } from '../auth/roles';
import { TokenRevocationService } from '../../modules/auth/token-revocation.service';

/**
 * Global authentication guard. Verifies the Bearer access token and attaches
 * the principal to `request.user`. Routes marked @Public are skipped.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly reflector: Reflector,
    private readonly revocation: TokenRevocationService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // WebSockets authenticate once at the handshake (ChatGateway), not per
    // message: there is no request here to read a Bearer header from.
    if (context.getType() !== 'http') return true;

    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    const token = this.extractToken(request);
    if (!token) throw AppException.unauthorized();

    let payload: AccessTokenPayload;
    try {
      payload = await this.jwt.verifyAsync<AccessTokenPayload>(token, {
        secret: this.config.get<string>('jwt.accessSecret'),
        algorithms: [JWT_ALGORITHM],
        issuer: this.config.get<string>('jwt.issuer'),
        audience: this.config.get<string>('jwt.audience'),
      });
    } catch {
      throw AppException.unauthorized('Sessão inválida ou expirada');
    }

    // B-02: an access token stays valid until it expires, so disabling a
    // member, changing their role or resetting their password must also kill
    // tokens already issued. The denylist throws 401 for a token minted at or
    // before the user's revocation instant (and when Redis is down — fail
    // closed). `iatMs` is the token's own millisecond issue time.
    await this.revocation.assertNotRevoked(payload.sub, payload.iatMs);

    request.user = {
      userId: payload.sub,
      organizationId: payload.org,
      role: payload.role,
    };
    return true;
  }

  private extractToken(request: Request): string | null {
    const header = request.headers.authorization;
    if (!header) return null;
    const [scheme, value] = header.split(' ');
    return scheme === 'Bearer' && value ? value : null;
  }
}
