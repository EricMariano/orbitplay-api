import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ParticipationRow } from '../../infra/database/schema/participations';
import type { TestRow } from '../../infra/database/schema/tests';
import { AppException } from '../../shared/errors/app.exception';
import type { GameView } from '../games/dto/game.dto';
import type { GamesService } from '../games/games.service';
import type { ParticipationsRepository } from './participations.repository';
import type { ParticipationsService } from './participations.service';
import { PlayerCatalogService } from './player-catalog.service';

const USER = '01920000-0000-7000-8000-0000000000c1';
const NOW = new Date('2026-11-30T15:00:00.000Z');

const makeGame = (over: Partial<GameView> = {}): GameView =>
  ({
    id: 'g1',
    title: 'Orbit Run',
    status: 'active',
    genre: 'action',
    coverUrl: 'https://cdn/cover.png',
    metrics: { playersTotal: 42 },
    ...over,
  }) as unknown as GameView;

const makeTest = (over: Partial<TestRow> = {}): TestRow =>
  ({
    id: 't1',
    gameId: 'g1',
    name: null,
    status: 'published',
    modelKey: 'free_exploration',
    rewardAmountCents: 1500,
    slotsTotal: 10,
    slotsTaken: 3,
    endsAt: new Date('2026-12-31T00:00:00.000Z'),
    ...over,
  }) as unknown as TestRow;

const day = (iso: string) => new Date(`${iso}T12:00:00.000Z`);

describe('PlayerCatalogService', () => {
  let repo: Record<
    | 'findOpenTestStats'
    | 'listPlayerTestsForGame'
    | 'findTestById'
    | 'findTestsByIds'
    | 'listValidatedRewardsForUser'
    | 'findAudiencePlatforms'
    | 'findLatestParticipations',
    ReturnType<typeof vi.fn>
  >;
  let participations: Record<'list' | 'toView', ReturnType<typeof vi.fn>>;
  let games: { getAnyOrg: ReturnType<typeof vi.fn> };
  let catalog: PlayerCatalogService;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    repo = {
      findOpenTestStats: vi.fn().mockResolvedValue({ openTests: 2, maxRewardCents: 3000 }),
      listPlayerTestsForGame: vi.fn().mockResolvedValue({ data: [makeTest()], nextCursor: 'c2' }),
      findTestById: vi.fn().mockResolvedValue(makeTest()),
      findTestsByIds: vi.fn().mockResolvedValue(new Map()),
      listValidatedRewardsForUser: vi.fn().mockResolvedValue([]),
      findAudiencePlatforms: vi.fn().mockResolvedValue(new Map()),
      findLatestParticipations: vi.fn().mockResolvedValue(new Map()),
    };
    participations = {
      list: vi.fn().mockResolvedValue({ data: [] }),
      toView: vi.fn(async (p: ParticipationRow) => ({ id: p.id, status: p.status })),
    };
    games = { getAnyOrg: vi.fn().mockResolvedValue(makeGame()) };
    catalog = new PlayerCatalogService(
      repo as unknown as ParticipationsRepository,
      participations as unknown as ParticipationsService,
      games as unknown as GamesService,
    );
  });

  afterEach(() => vi.useRealTimers());

  describe('visibility', () => {
    it.each(['draft', 'archived'])('reads a %s game as 404', async (status) => {
      games.getAnyOrg.mockResolvedValue(makeGame({ status } as Partial<GameView>));

      await expect(catalog.getGame('g1')).rejects.toMatchObject({ status: 404 });
      await expect(catalog.listGameTests('g1', USER, { limit: 20 } as never)).rejects.toMatchObject(
        { status: 404 },
      );
      expect(repo.listPlayerTestsForGame).not.toHaveBeenCalled();
    });

    it('shows an active game with its open-test stats', async () => {
      await expect(catalog.getGame('g1')).resolves.toMatchObject({
        game: { id: 'g1' },
        playersTotal: 42,
        openTests: 2,
        maxRewardCents: 3000,
      });
    });

    it('reads a draft or unknown test as 404', async () => {
      repo.findTestById.mockResolvedValue(makeTest({ status: 'draft' }));
      await expect(catalog.getTest('t1', USER)).rejects.toMatchObject({ status: 404 });

      repo.findTestById.mockResolvedValue(null);
      await expect(catalog.getTest('t1', USER)).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('test cards', () => {
    it('never shows negative spots, keeps only known platforms and falls back to the game title', async () => {
      repo.findTestById.mockResolvedValue(makeTest({ slotsTotal: 5, slotsTaken: 7 }));
      repo.findAudiencePlatforms.mockResolvedValue(
        new Map([['t1', ['windows', 'nintendo64', 'android']]]),
      );

      const view = await catalog.getTest('t1', USER);

      expect(view).toMatchObject({
        title: 'Orbit Run',
        spotsLeft: 0,
        platforms: ['windows', 'android'],
        participation: null,
        cta: 'unavailable',
        disabled: true,
        disabledReason: 'Vagas esgotadas',
      });
    });

    it("shows the player's own participation, which wins over a full test", async () => {
      repo.findTestById.mockResolvedValue(makeTest({ name: 'Beta fechado', slotsTaken: 10 }));
      repo.findLatestParticipations.mockResolvedValue(
        new Map([['t1', { id: 'p1', status: 'playing' } as ParticipationRow]]),
      );

      const view = await catalog.getTest('t1', USER);

      expect(view.title).toBe('Beta fechado');
      expect(view.participation).toEqual({ id: 'p1', status: 'playing' });
      expect(view.disabled).toBe(false);
    });
  });

  describe('home', () => {
    const participation = (id: string, testId: string, gameId: string, status: string) => ({
      id,
      testId,
      gameId,
      status,
    });

    it('skips tests of a deleted game, and continues the first unfinished one', async () => {
      participations.list.mockResolvedValue({
        data: [
          participation('p1', 't1', 'g1', 'completed'),
          participation('p2', 't2', 'gone', 'playing'),
          participation('p3', 't3', 'g1', 'tutorial'),
        ],
      });
      repo.findTestsByIds.mockResolvedValue(
        new Map([
          ['t1', makeTest({ id: 't1' })],
          ['t2', makeTest({ id: 't2' })],
          ['t3', makeTest({ id: 't3', name: 'Tutorial' })],
        ]),
      );
      games.getAnyOrg.mockImplementation(async (id: string) => {
        if (id === 'gone') throw AppException.notFound();
        return makeGame({ id });
      });

      const home = await catalog.home(USER);

      expect(home.tests.map((t) => t.participationId)).toEqual(['p1', 'p3']);
      expect(home.continuing).toMatchObject({
        participationId: 'p3',
        title: 'Tutorial',
        progress: 25,
      });
      expect(home.tests[0].progress).toBe(100);
    });

    it('still fails on any other error loading a game', async () => {
      participations.list.mockResolvedValue({ data: [participation('p1', 't1', 'g1', 'playing')] });
      games.getAnyOrg.mockRejectedValue(new Error('connection lost'));

      await expect(catalog.home(USER)).rejects.toThrow('connection lost');
    });

    it('sums earnings in the first reward currency, with a 7-day UTC series', async () => {
      repo.listValidatedRewardsForUser.mockResolvedValue([
        { rewardCents: 1000, currency: 'BRL', validatedAt: day('2026-11-30') },
        { rewardCents: 500, currency: null, validatedAt: day('2026-11-24') }, // null = BRL
        { rewardCents: 700, currency: 'BRL', validatedAt: day('2026-11-23') }, // 8 days ago: total only
        { rewardCents: 9999, currency: 'USD', validatedAt: day('2026-11-30') }, // other currency
        { rewardCents: null, currency: 'BRL', validatedAt: day('2026-11-30') },
      ]);

      const { earnings } = await catalog.home(USER);

      expect(earnings.currency).toBe('BRL');
      expect(earnings.series.map((d) => d.date)).toEqual([
        '2026-11-24',
        '2026-11-25',
        '2026-11-26',
        '2026-11-27',
        '2026-11-28',
        '2026-11-29',
        '2026-11-30',
      ]);
      expect(earnings.series[0].amountCents).toBe(500);
      expect(earnings.series[6].amountCents).toBe(1000);
      expect(earnings.last7DaysCents).toBe(1500);
      expect(earnings.totalValidatedCents).toBe(2200);
    });

    it('starts with nothing to continue and BRL zeros for a new player', async () => {
      const home = await catalog.home(USER);

      expect(home).toMatchObject({ continuing: null, tests: [] });
      expect(home.earnings).toMatchObject({
        currency: 'BRL',
        last7DaysCents: 0,
        totalValidatedCents: 0,
      });
      expect(home.earnings.series).toHaveLength(7);
    });
  });
});
