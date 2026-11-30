import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppException } from '../../shared/errors/app.exception';
import type { GameView } from '../games/dto/game.dto';
import type { GamesService } from '../games/games.service';
import { FEED_MAX_ITEMS } from './dto/feed.dto';
import type { FeedRepository } from './feed.repository';
import { FeedService } from './feed.service';

const USER = '01920000-0000-7000-8000-0000000000c1';
const ids = ['g1', 'g2', 'g3', 'g4', 'g5'];
const game = (id: string) => ({ id, title: `Game ${id}` }) as unknown as GameView;
const cursorAt = (offset: number) => Buffer.from(String(offset)).toString('base64url');

describe('FeedService', () => {
  let repo: Record<'findValidSnapshot' | 'createSnapshot', ReturnType<typeof vi.fn>>;
  let games: Record<'listActiveAnyOrg' | 'getAnyOrg', ReturnType<typeof vi.fn>>;
  let feed: FeedService;

  beforeEach(() => {
    repo = {
      findValidSnapshot: vi.fn().mockResolvedValue(null),
      createSnapshot: vi.fn(async (_user: string, itemIds: string[]) => ({
        seed: 'new-seed',
        itemIds,
      })),
    };
    games = {
      listActiveAnyOrg: vi.fn().mockResolvedValue(ids.map(game)),
      getAnyOrg: vi.fn(async (id: string) => game(id)),
    };
    feed = new FeedService(repo as unknown as FeedRepository, games as unknown as GamesService);
  });

  it('freezes a new ranking of active games when there is no seed', async () => {
    const page = await feed.getFeed(USER, { limit: 2 } as never);

    expect(games.listActiveAnyOrg).toHaveBeenCalledWith(FEED_MAX_ITEMS);
    expect(repo.createSnapshot).toHaveBeenCalledWith(USER, ids);
    expect(page).toEqual({
      data: [game('g1'), game('g2')],
      nextCursor: cursorAt(2),
      seed: 'new-seed',
    });
  });

  it('keeps the frozen order for a valid seed, without ranking again', async () => {
    repo.findValidSnapshot.mockResolvedValue({ seed: 'old-seed', itemIds: ['g4', 'g2', 'g9'] });

    const page = await feed.getFeed(USER, { limit: 2, seed: 'old-seed' } as never);

    expect(repo.findValidSnapshot).toHaveBeenCalledWith(USER, 'old-seed');
    expect(games.listActiveAnyOrg).not.toHaveBeenCalled();
    expect(page.data.map((g) => g.id)).toEqual(['g4', 'g2']);
    expect(page.seed).toBe('old-seed');
  });

  it('ranks again when the seed expired', async () => {
    const page = await feed.getFeed(USER, { limit: 2, seed: 'expired' } as never);

    expect(repo.createSnapshot).toHaveBeenCalledTimes(1);
    expect(page.seed).toBe('new-seed');
  });

  it('pages through the snapshot until the last page, which has no next cursor', async () => {
    const second = await feed.getFeed(USER, { limit: 2, cursor: cursorAt(2) } as never);
    const last = await feed.getFeed(USER, { limit: 2, cursor: cursorAt(4) } as never);

    expect(second).toMatchObject({ data: [game('g3'), game('g4')], nextCursor: cursorAt(4) });
    expect(last).toMatchObject({ data: [game('g5')], nextCursor: null });
  });

  it.each([
    ['garbage', 'not-a-cursor!!'],
    ['a negative offset', cursorAt(-3)],
    ['a fraction', Buffer.from('1.5').toString('base64url')],
  ])('starts from the top for a cursor that is %s', async (_label, cursor) => {
    const page = await feed.getFeed(USER, { limit: 2, cursor } as never);
    expect(page.data.map((g) => g.id)).toEqual(['g1', 'g2']);
  });

  it('skips a game deleted after the snapshot, instead of failing the page', async () => {
    games.getAnyOrg.mockImplementation(async (id: string) => {
      if (id === 'g2') throw AppException.notFound();
      return game(id);
    });

    const page = await feed.getFeed(USER, { limit: 3 } as never);

    expect(page.data.map((g) => g.id)).toEqual(['g1', 'g3']);
    expect(page.nextCursor).toBe(cursorAt(3));
  });

  it('still fails the page on any other error', async () => {
    games.getAnyOrg.mockRejectedValue(new Error('connection lost'));

    await expect(feed.getFeed(USER, { limit: 2 } as never)).rejects.toThrow('connection lost');
  });
});
