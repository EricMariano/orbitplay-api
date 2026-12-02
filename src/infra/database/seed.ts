import 'dotenv/config';
import * as argon2 from 'argon2';
import { randomBytes } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

/**
 * Deterministic, idempotent seed — part of the architecture, not a convenience.
 * Without the plug-in / desktop app / payments, this is the ONLY source of data
 * for building reports later. Re-running it is safe (onConflictDoNothing).
 *
 * Org model (decision §1.1): one organization (studio) with four members, one
 * per role. All four share one password, chosen per run (never a fixed one in
 * the code or the README): SEED_PASSWORD from the environment, or a random one
 * printed on the console. See I-06 in the security audit.
 */

// Fixed ids → deterministic across runs.
export const ORG_ID = '01920000-0000-7000-8000-0000000000a1';
const ROLE_IDS = {
  owner: '01920000-0000-7000-8000-0000000000b1',
  admin: '01920000-0000-7000-8000-0000000000b2',
  studio: '01920000-0000-7000-8000-0000000000b3',
  player: '01920000-0000-7000-8000-0000000000b4',
} as const;
export const USER_IDS = {
  owner: '01920000-0000-7000-8000-0000000000c1',
  admin: '01920000-0000-7000-8000-0000000000c2',
  studio: '01920000-0000-7000-8000-0000000000c3',
  player: '01920000-0000-7000-8000-0000000000c4',
} as const;
export const GAME_IDS = {
  one: '01920000-0000-7000-8000-0000000000d1',
  two: '01920000-0000-7000-8000-0000000000d2',
} as const;

export const SEED_EMAILS = {
  owner: 'owner@orbitplay.dev',
  admin: 'admin@orbitplay.dev',
  studio: 'studio@orbitplay.dev',
  player: 'player@orbitplay.dev',
} as const;

/** Minimum length accepted for SEED_PASSWORD. */
export const SEED_PASSWORD_MIN_LENGTH = 12;

const LOCAL_DATABASE_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * The seed creates owner/admin accounts with a password every seeded user
 * shares, so it only ever runs against a database on this machine: a staging
 * or demo database reachable from the internet must not get them.
 */
export function assertLocalDatabaseUrl(databaseUrl: string): void {
  let host: string;
  try {
    host = new URL(databaseUrl).hostname;
  } catch {
    throw new Error('DATABASE_URL is not a valid URL');
  }
  if (!LOCAL_DATABASE_HOSTS.has(host)) {
    throw new Error(
      `db:seed only runs against a local database (localhost); DATABASE_URL points at "${host}"`,
    );
  }
}

/**
 * Password for the seeded users: SEED_PASSWORD when set (at least
 * SEED_PASSWORD_MIN_LENGTH characters), otherwise a random one for this run.
 */
export function resolveSeedPassword(fromEnv: string | undefined): {
  password: string;
  generated: boolean;
} {
  if (fromEnv !== undefined && fromEnv !== '') {
    if (fromEnv.length < SEED_PASSWORD_MIN_LENGTH) {
      throw new Error(`SEED_PASSWORD must have at least ${SEED_PASSWORD_MIN_LENGTH} characters`);
    }
    return { password: fromEnv, generated: false };
  }
  return { password: randomBytes(18).toString('base64url'), generated: true };
}

export async function seedDatabase(
  databaseUrl: string,
  password: string,
  quiet = false,
): Promise<void> {
  assertLocalDatabaseUrl(databaseUrl);
  const log = (msg: string) => {
    if (!quiet) console.log(msg);
  };
  const client = postgres(databaseUrl, { max: 1 });
  const db = drizzle(client, { schema, casing: 'snake_case' });

  try {
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });

    // 1) Roles
    await db
      .insert(schema.roles)
      .values([
        { id: ROLE_IDS.owner, key: 'owner', label: 'Owner' },
        { id: ROLE_IDS.admin, key: 'admin', label: 'Admin' },
        { id: ROLE_IDS.studio, key: 'studio', label: 'Estúdio' },
        { id: ROLE_IDS.player, key: 'player', label: 'Jogador' },
      ])
      .onConflictDoNothing();

    // 2) Users (one per role)
    await db
      .insert(schema.users)
      .values([
        {
          id: USER_IDS.owner,
          email: 'owner@orbitplay.dev',
          passwordHash,
          displayName: 'Olivia Owner',
          birthdate: '1990-01-01',
        },
        {
          id: USER_IDS.admin,
          email: 'admin@orbitplay.dev',
          passwordHash,
          displayName: 'Adam Admin',
          birthdate: '1990-01-01',
        },
        {
          id: USER_IDS.studio,
          email: 'studio@orbitplay.dev',
          passwordHash,
          displayName: 'Sofia Studio',
          birthdate: '1990-01-01',
        },
        {
          id: USER_IDS.player,
          email: 'player@orbitplay.dev',
          passwordHash,
          displayName: 'Pedro Player',
          birthdate: '1995-06-15',
        },
      ])
      .onConflictDoNothing();

    // 3) Organization (owned by the owner user)
    await db
      .insert(schema.organizations)
      .values({
        id: ORG_ID,
        name: 'OrbitPlay Studio Demo',
        slug: 'orbitplay-studio-demo',
        ownerUserId: USER_IDS.owner,
      })
      .onConflictDoNothing();

    // 4) Memberships (each user → org with their role)
    await db
      .insert(schema.memberships)
      .values([
        { organizationId: ORG_ID, userId: USER_IDS.owner, roleId: ROLE_IDS.owner },
        { organizationId: ORG_ID, userId: USER_IDS.admin, roleId: ROLE_IDS.admin },
        { organizationId: ORG_ID, userId: USER_IDS.studio, roleId: ROLE_IDS.studio },
        { organizationId: ORG_ID, userId: USER_IDS.player, roleId: ROLE_IDS.player },
      ])
      .onConflictDoNothing();

    // 5) Two games with metadata
    await db
      .insert(schema.games)
      .values([
        {
          id: GAME_IDS.one,
          organizationId: ORG_ID,
          title: 'Nebula Drift',
          slug: 'nebula-drift',
          description: 'Corrida espacial arcade para testar sensação de velocidade.',
          genre: 'Arcade Racing',
          platform: 'PC',
          status: 'active',
        },
        {
          id: GAME_IDS.two,
          organizationId: ORG_ID,
          title: 'Hollow Keep',
          slug: 'hollow-keep',
          description: 'Metroidvania sombrio para avaliar curva de dificuldade.',
          genre: 'Metroidvania',
          platform: 'PC',
          status: 'draft',
        },
      ])
      .onConflictDoNothing();

    // 6) Gamification catalog (M12) — placeholder copy, same status as the
    //    M4 test-models catalog: no product/Figma handoff for this content
    //    yet, but the shape (key/name/description/rewardXp) is real.
    await db
      .insert(schema.achievements)
      .values([
        {
          key: 'first_test_completed',
          name: 'Primeira Missão',
          description: 'Concluiu seu primeiro teste com sessão válida.',
        },
        {
          key: 'five_tests_completed',
          name: 'Testador Veterano',
          description: 'Concluiu 5 testes com sessão válida.',
        },
        {
          key: 'first_review',
          name: 'Crítico de Plantão',
          description: 'Avaliou um jogo pela primeira vez.',
        },
      ])
      .onConflictDoNothing();

    await db
      .insert(schema.missions)
      .values([
        {
          key: 'complete_one_test_this_week',
          name: 'Missão da Semana',
          description: 'Conclua 1 teste com sessão válida esta semana.',
          rewardXp: 50,
        },
        {
          key: 'leave_one_review',
          name: 'Dê sua Opinião',
          description: 'Avalie um jogo que você testou.',
          rewardXp: 20,
        },
      ])
      .onConflictDoNothing();

    log('✓ seed complete');
    log('  Organization: OrbitPlay Studio Demo');
    log(
      '  owner@orbitplay.dev · admin@orbitplay.dev · studio@orbitplay.dev · player@orbitplay.dev',
    );
  } finally {
    await client.end({ timeout: 5 });
  }
}

async function seed(): Promise<void> {
  // Demo accounts: never in production. The role catalog a production
  // database needs comes from the migrations
  // (drizzle/manual/0002_roles_catalog.sql).
  if (process.env.NODE_ENV === 'production') {
    throw new Error('db:seed is disabled in production');
  }
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required to seed');
  const { password, generated } = resolveSeedPassword(process.env.SEED_PASSWORD);
  await seedDatabase(url, password);
  if (generated) {
    console.log(`  Password for ALL seed users (generated for this run): ${password}`);
    console.log(
      '  Set SEED_PASSWORD in .env to choose it. Users that already existed keep theirs.',
    );
  } else {
    console.log('  Password for ALL seed users: the SEED_PASSWORD from the environment');
  }
}

// Only run when invoked directly (pnpm db:seed), not when imported by tests.
if (require.main === module) {
  seed().catch((err) => {
    console.error('✗ seed failed');
    console.error(err);
    process.exit(1);
  });
}
