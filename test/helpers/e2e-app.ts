import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import type { Server } from 'node:net';
import { AppModule } from '../../src/app.module';
import type { Redis } from 'ioredis';
import { LOGIN_BACKOFF_KEY_PREFIX } from '../../src/modules/auth/login-backoff';
import { RedisIoAdapter } from '../../src/infra/redis/redis-io.adapter';
import { THROTTLE_KEY_PREFIX } from '../../src/infra/redis/redis-throttler.storage';
import { REDIS_CLIENT } from '../../src/infra/redis/redis.tokens';
import {
  NOTIFICATION_PORT,
  type EmailMessage,
  type NotificationPort,
} from '../../src/shared/ports/notification.port';

/** In-memory NotificationPort so e2e can assert on outbound mail without Mailhog. */
export class CapturingMailAdapter implements NotificationPort {
  readonly sent: EmailMessage[] = [];

  async sendEmail(message: EmailMessage): Promise<void> {
    this.sent.push(message);
  }

  clear(): void {
    this.sent.length = 0;
  }

  /** Pull the raw reset token from the last recovery e-mail body. */
  lastResetToken(): string | undefined {
    const last = this.sent.at(-1);
    if (!last) return undefined;
    const fromLink = /reset-password\?token=([A-Za-z0-9_-]+)/.exec(last.text);
    if (fromLink) return fromLink[1];
    const fromPlain = /token diretamente: ([A-Za-z0-9_-]+)/.exec(last.text);
    return fromPlain?.[1];
  }
}

export interface E2EAppOptions {
  /** When set, replaces the real SMTP adapter with this capturing one. */
  mail?: CapturingMailAdapter;
  /**
   * Installs the Redis-backed Socket.IO adapter, like main.ts does. Opt-in so
   * the REST-only specs don't open Redis pub/sub connections they never use —
   * the chat spec needs it to exercise the real broadcast path.
   */
  realtime?: boolean;
}

/** Boots the full app for e2e (with cookie parsing, like main.ts). */
export async function createE2EApp(options: E2EAppOptions = {}): Promise<INestApplication> {
  const builder = Test.createTestingModule({ imports: [AppModule] });
  if (options.mail) {
    builder.overrideProvider(NOTIFICATION_PORT).useValue(options.mail);
  }
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await clearRateLimits(app);
  app.use(cookieParser());

  if (options.realtime) {
    const adapter = new RedisIoAdapter(app);
    await adapter.connect();
    app.useWebSocketAdapter(adapter);
  }

  // Listen once on an IPv4 loopback port instead of letting supertest call
  // `listen(0)` per request: that binds `::`, and on macOS the kernel may hand
  // out a port another process already holds on 127.0.0.1 — supertest then
  // dials 127.0.0.1:<port>, reaches that process and gets "socket hang up".
  // Binding 127.0.0.1 itself only yields ports free on that address, and
  // supertest reuses an already-listening server as is.
  await app.listen(0, '127.0.0.1');
  return app;
}

/**
 * The per-IP limits live in Redis, shared by every app instance; every spec
 * calls from 127.0.0.1. Start each app with no hits counted, as the old
 * per-process store did, so one spec's logins don't throttle the next. Same
 * for the login backoff, whose failures are remembered for an hour.
 */
async function clearRateLimits(app: INestApplication): Promise<void> {
  const redis = app.get<Redis>(REDIS_CLIENT);
  for (const prefix of [THROTTLE_KEY_PREFIX, LOGIN_BACKOFF_KEY_PREFIX]) {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 500);
      if (keys.length) await redis.del(...keys);
      cursor = next;
    } while (cursor !== '0');
  }
}

/** Returns the app's TCP port — sockets need a real port. */
export async function listenOnRandomPort(app: INestApplication): Promise<number> {
  const address = (app.getHttpServer() as Server).address();
  if (!address || typeof address === 'string') throw new Error('Servidor sem porta TCP');
  return address.port;
}
