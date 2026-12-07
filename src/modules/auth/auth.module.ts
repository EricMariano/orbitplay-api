import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import type { DurationString } from '../../config/env.schema';
import { ThrottlerModule } from '@nestjs/throttler';
import { RedisThrottlerStorage } from '../../infra/redis/redis-throttler.storage';
import { AuthController } from './auth.controller';
import { AuthRepository } from './auth.repository';
import { AuthService } from './auth.service';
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
        signOptions: { expiresIn: config.get<DurationString>('jwt.accessTtl') },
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
  providers: [AuthService, AuthRepository, PasswordService, TokenService, TokenRevocationService],
  // TokenRevocationService is exported so the JwtAuthGuard (global) and other
  // modules (orgs) can revoke/consult the access-token denylist via a service,
  // never reaching into Redis or a repository directly.
  exports: [JwtModule, PasswordService, AuthService, TokenRevocationService],
})
export class AuthModule {}
