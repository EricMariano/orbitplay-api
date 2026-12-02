import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import { ZodValidationPipe } from 'nestjs-zod';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { loadConfiguration } from './config/configuration';
import { validateEnv } from './config/env.schema';
import { LOG_REDACT_PATHS, serializeRequest } from './config/log-redaction';
import { resolveRequestId } from './config/request-id';
import { DatabaseModule } from './infra/database/database.module';
import { FakesModule } from './infra/fakes/fakes.module';
import { MailModule } from './infra/mail/mail.module';
import { QueueModule } from './infra/queue/queue.module';
import { RedisModule } from './infra/redis/redis.module';
import { StorageModule } from './infra/storage/storage.module';
import { TelemetryModule } from './infra/telemetry/telemetry.module';
import { AccessModule } from './modules/access/access.module';
import { AuditModule } from './modules/audit/audit.module';
import { BuildsModule } from './modules/builds/builds.module';
import { ChatRealtimeModule } from './modules/chat/chat-realtime.module';
import { ChatModule } from './modules/chat/chat.module';
import { CommunityModule } from './modules/community/community.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { GamesModule } from './modules/games/games.module';
import { GamificationModule } from './modules/gamification/gamification.module';
import { HealthModule } from './modules/health/health.module';
import { MediaModule } from './modules/media/media.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { AuthModule } from './modules/auth/auth.module';
import { OrgsModule } from './modules/orgs/orgs.module';
import { ParticipationsModule } from './modules/participations/participations.module';
import { ReportsModule } from './modules/reports/reports.module';
import { TestModelsModule } from './modules/test-models/test-models.module';
import { TestsModule } from './modules/tests/tests.module';
import { HttpExceptionFilter } from './shared/filters/http-exception.filter';
import { AppThrottlerGuard } from './shared/guards/app-throttler.guard';
import { JwtAuthGuard } from './shared/guards/jwt-auth.guard';
import { OrgScopeGuard } from './shared/guards/org-scope.guard';
import { RolesGuard } from './shared/guards/roles.guard';
import { IdempotencyInterceptor } from './shared/interceptors/idempotency.interceptor';
import { PlayerModule } from './modules/player/player.module';

@Module({
  imports: [
    // Boot-time env validation: fails fast, naming the missing/invalid var.
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      validate: validateEnv,
      load: [loadConfiguration],
    }),
    LoggerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        pinoHttp: {
          level:
            config.get<string>('nodeEnv') === 'test'
              ? 'silent'
              : config.get<boolean>('isProduction')
                ? 'info'
                : 'debug',
          // Propagate/gen a requestId, echo it back, and surface it as req.id so
          // it lands in the error envelope, every log line and audit_log. A
          // client-sent id is only adopted when well-formed (resolveRequestId).
          genReqId: (req: IncomingMessage, res: ServerResponse) => {
            const id = resolveRequestId(req.headers['x-request-id']);
            res.setHeader('x-request-id', id);
            return id;
          },
          // Credential headers and the play token in the URL (see log-redaction).
          redact: LOG_REDACT_PATHS,
          serializers: { req: serializeRequest },
          transport: config.get<boolean>('isProduction')
            ? undefined
            : { target: 'pino-pretty', options: { singleLine: true } },
        },
      }),
    }),

    // Infra (all global)
    DatabaseModule,
    RedisModule,
    StorageModule,
    MailModule,
    TelemetryModule,
    FakesModule,
    QueueModule,
    AuditModule,
    ChatRealtimeModule,

    // Feature modules
    HealthModule,
    AuthModule,
    OrgsModule,
    GamesModule,
    AccessModule,
    MediaModule,
    NotificationsModule,
    TestModelsModule,
    TestsModule,
    BuildsModule,
    ParticipationsModule,
    CommunityModule,
    ChatModule,
    GamificationModule,
    PlayerModule,
    ReportsModule,
    DashboardModule,
  ],
  providers: [
    // Order matters: authenticate, THEN rate-limit (needs request.user to count
    // per user), THEN assert an org scope, THEN authorize — so a caller denied
    // by scope/role still spends its budget.
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: AppThrottlerGuard },
    { provide: APP_GUARD, useClass: OrgScopeGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    // Single validation pipe (Zod) → drives both runtime validation and OpenAPI.
    { provide: APP_PIPE, useClass: ZodValidationPipe },
    // Single error envelope for the whole API.
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
    // Idempotency (audit interceptor is registered in AuditModule).
    { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
  ],
})
export class AppModule {}
