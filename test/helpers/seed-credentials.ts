/**
 * Password the e2e suite seeds its own database (orbitplay_test, on localhost)
 * with. Test-only: `pnpm db:seed` never uses a fixed password (I-06).
 */
export const SEED_PASSWORD = 'Orbit@E2eSeed123';
