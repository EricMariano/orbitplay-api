import { Global, Inject, Module, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

export const PG_CLIENT = Symbol('PG_CLIENT');
export const DRIZZLE = Symbol('DRIZZLE');

export type Database = PostgresJsDatabase<typeof schema>;

/** The handle `db.transaction(...)` passes to its callback — same query API as `Database`. */
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

/** The pool or an open transaction — for repository writes that must join a caller's transaction. */
export type DbExecutor = Database | Transaction;

/**
 * Server-side ceiling for any single statement on the API pool. A runaway
 * query (missing index, pathological report, lock wait) is cancelled by
 * Postgres instead of pinning one of the pool's connections and the request
 * behind it. Migrations open their own client (`migrate.ts`) and the worker
 * has its own, larger, ceiling (`src/workers/deps.ts`), so neither gets this.
 */
export const API_STATEMENT_TIMEOUT_MS = 30_000;

/**
 * Global database module. Provides the raw postgres-js client (PG_CLIENT, used
 * by the telemetry adapter's raw SQL) and the Drizzle instance (DRIZZLE) used
 * by every repository. casing:'snake_case' maps camelCase schema keys to the
 * snake_case columns the migrations create.
 *
 * postgres-js connects lazily and reconnects on the next query after a dropped
 * connection (queries in flight at that moment do fail). The explicit timeouts
 * below keep an unreachable database from holding requests for the library
 * default (30s connect timeout) and recycle idle connections so stale sockets
 * after a DB restart don't linger in the pool. `statement_timeout` is sent as a
 * startup parameter, so it applies to every connection the pool opens.
 *
 * Pool size, idle timeout and max lifetime come from config
 * (`DATABASE_POOL_MAX` / `_IDLE_TIMEOUT` / `_MAX_LIFETIME`), defaulting to the
 * previous hard-coded values (10 / 30s / no lifetime) so the behaviour is
 * unchanged unless an operator tunes them.
 */
@Global()
@Module({
  providers: [
    {
      provide: PG_CLIENT,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const url = config.get<string>('database.url')!;
        const max = config.get<number>('database.pool.max')!;
        const idleTimeout = config.get<number>('database.pool.idleTimeout')!;
        const maxLifetime = config.get<number>('database.pool.maxLifetime')!;
        return postgres(url, {
          max,
          connect_timeout: 10, // seconds
          idle_timeout: idleTimeout, // seconds
          // 0 means "no ceiling": postgres-js treats null as never force-recycle.
          max_lifetime: maxLifetime > 0 ? maxLifetime : null,
          connection: { statement_timeout: API_STATEMENT_TIMEOUT_MS },
        });
      },
    },
    {
      provide: DRIZZLE,
      inject: [PG_CLIENT],
      useFactory: (client: postgres.Sql) => drizzle(client, { schema, casing: 'snake_case' }),
    },
  ],
  exports: [PG_CLIENT, DRIZZLE],
})
export class DatabaseModule implements OnModuleDestroy {
  constructor(@Inject(PG_CLIENT) private readonly client: postgres.Sql) {}

  async onModuleDestroy(): Promise<void> {
    await this.client.end({ timeout: 5 });
  }
}
