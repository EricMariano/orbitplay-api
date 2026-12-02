import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createHash } from 'node:crypto';
import { newId } from '../../infra/database/schema/_helpers';
import {
  JWT_ALGORITHM,
  type AccessTokenPayload,
  type RefreshTokenPayload,
} from '../../shared/auth/jwt-payload';

export interface IssuedRefreshToken {
  token: string; // the signed JWT (goes in the httpOnly cookie)
  tokenId: string; // jti — primary key of the stored row
  familyId: string;
  tokenHash: string; // sha256 of the token (only the hash is stored)
  expiresAt: Date;
}

/**
 * Signs/verifies access and refresh tokens and hashes refresh tokens for
 * storage. Only hashes are persisted; the raw refresh token exists solely in
 * the client's httpOnly cookie.
 */
@Injectable()
export class TokenService {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Signs an access token, stamping the millisecond issue time (`iatMs`) the
   * revocation denylist needs (B-02). The caller passes the identity claims;
   * `iatMs` is set here so every issued token carries it.
   */
  signAccessToken(payload: Omit<AccessTokenPayload, 'iatMs'>): Promise<string> {
    const full: AccessTokenPayload = { ...payload, iatMs: Date.now() };
    return this.jwt.signAsync(full, {
      secret: this.config.get<string>('jwt.accessSecret'),
      algorithm: JWT_ALGORITHM,
      // Config holds a duration string like "15m"; jsonwebtoken/ms parses it at
      // runtime. Cast bridges the ms StringValue literal-type friction.
      expiresIn: this.config.get<string>('jwt.accessTtl') as unknown as number,
    });
  }

  async createRefreshToken(params: {
    userId: string;
    organizationId: string;
    familyId?: string;
  }): Promise<IssuedRefreshToken> {
    const tokenId = newId();
    const familyId = params.familyId ?? newId();
    const payload: RefreshTokenPayload = {
      sub: params.userId,
      org: params.organizationId,
      familyId,
      tokenId,
    };
    const token = await this.jwt.signAsync(payload, {
      secret: this.config.get<string>('jwt.refreshSecret'),
      algorithm: JWT_ALGORITHM,
      expiresIn: this.config.get<string>('jwt.refreshTtl') as unknown as number,
    });
    const expiresAt = new Date(Date.now() + this.config.get<number>('jwt.refreshTtlMs')!);
    return { token, tokenId, familyId, tokenHash: this.hashToken(token), expiresAt };
  }

  verifyRefreshToken(token: string): Promise<RefreshTokenPayload> {
    return this.jwt.verifyAsync<RefreshTokenPayload>(token, {
      secret: this.config.get<string>('jwt.refreshSecret'),
      algorithms: [JWT_ALGORITHM],
    });
  }

  hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }
}
