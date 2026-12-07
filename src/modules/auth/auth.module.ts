import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import type { DurationString } from '../../config/env.schema';
import { ThrottlerModule } from '@nestjs/throttler';
import { RedisThrottlerStorage } from '../../infra/redis/redis-throttler.storage';
import { AuthController } from './auth.controller';
import { AuthRepository } from './auth.repository';
import { AuthService } from './auth.service';
import { IdentifierRateLimiter } from './identifier-rate-limiter';
import { InviteService } from './invite.service';
import { PasswordResetService } from './password-reset.service';
import { PasswordService } from './password.service';
import { TokenRevocationService } from './token-revocation.service';
import { TokenService } from './token.service';

@Module({
  imports: [
    // JwtService is used for access tokens by default; refresh tokens are signed
    // with the refresh secret passed explicitly at sign time (TokenService).
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('jwt.accessSecret'),
        signOptions: {
          expiresIn: config.get<DurationString>('jwt.accessTtl'),
          issuer: config.get<string>('jwt.issuer'),
          audience: config.get<string>('jwt.audience'),
        },
      }),
    }),
    ThrottlerModule.forRootAsync({
      inject: [ConfigService, RedisThrottlerStorage],
      useFactory: (config: ConfigService, storage: RedisThrottlerStorage) => ({
        // Shared by every replica; falls back to memory while Redis is down.
        storage,
        throttlers: [
          {
            name: 'default',
            ttl: config.get<number>('authThrottle.ttl')! * 1000, // seconds → ms
            limit: config.get<number>('authThrottle.limit')!,
          },
          {
            // Opt-in only on GET /auth/signup/availability (see AuthController).
            name: 'availability',
            ttl: config.get<number>('authThrottle.availabilityTtl')! * 1000,
            limit: config.get<number>('authThrottle.availabilityLimit')!,
          },
        ],
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    AuthRepository,
    PasswordService,
    TokenService,
    TokenRevocationService,
    IdentifierRateLimiter,
    InviteService,
    PasswordResetService,
  ],
  // InviteService and PasswordResetService are exported so OrgsService depends
  // on just those (B-15) instead of the whole AuthService.
  // TokenRevocationService is exported so the JwtAuthGuard (global) and orgs
  // can revoke/consult the access-token denylist via a service (B-02).
  exports: [
    JwtModule,
    PasswordService,
    AuthService,
    InviteService,
    PasswordResetService,
    TokenRevocationService,
  ],
})
export class AuthModule {}
