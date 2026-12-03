import type { Request } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameAssetRow } from '../../infra/database/schema/game-assets';
import type { GameRow } from '../../infra/database/schema/games';
import { AppException } from '../../shared/errors/app.exception';
import { drainAuditDrafts } from '../../shared/audit/audit-context';
import type { StoragePort } from '../../shared/ports/storage.port';
import { EMPTY_GAME_METRICS, EMPTY_GAME_SPECS, MAX_GAME_ASSET_BYTES } from './dto/game.dto';
import { GamesService } from './games.service';
import type { GamesRepository } from './games.repository';
import type { DashboardKpiCache } from '../../infra/redis/dashboard-kpi-cache';
import type { ChatRealtimeService } from '../chat/chat.realtime';

const ORG = '01920000-0000-7000-8000-0000000000a1';
const GAME_ID = '01920000-0000-7000-8000-0000000000d1';

function makeRow(overrides: Partial<GameRow> = {}): GameRow {
  const now = new Date('2026-01-01T00:00:00.000Z');
  return {
    id: GAME_ID,
    organizationId: ORG,
    title: 'Nebula Drift',
    slug: 'nebula-drift',
    description: null,
    genre: null,
    platform: null,
    tagline: null,
    genres: [],
    subgenres: [],
    supportedPlatforms: [],
    gameModes: [],
    engine: null,
    developmentStage: null,
    ageRating: null,
    languages: [],
    trailerUrl: null,
    status: 'draft',
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    ...overrides,
  };
}

function makeAsset(overrides: Partial<GameAssetRow> = {}): GameAssetRow {
  const now = new Date('2026-01-01T00:00:00.000Z');
  return {
    id: '01920000-0000-7000-8000-0000000000aa',
    organizationId: ORG,
    gameId: GAME_ID,
    kind: 'cover',
    storageKey: `orgs/${ORG}/games/${GAME_ID}/assets/cover/01920000-0000-7000-8000-0000000000aa.png`,
    contentType: 'image/png',
    sizeBytes: 128,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    ...overrides,
  };
}

describe('GamesService', () => {
  let repo: {
    listInOrg: ReturnType<typeof vi.fn>;
    listFilteredInOrg: ReturnType<typeof vi.fn>;
    getByIdInOrgOrThrow: ReturnType<typeof vi.fn>;
    findByIdInOrg: ReturnType<typeof vi.fn>;
    findBySlugInOrg: ReturnType<typeof vi.fn>;
    createInOrg: ReturnType<typeof vi.fn>;
    updateByIdInOrg: ReturnType<typeof vi.fn>;
    softDeleteByIdInOrg: ReturnType<typeof vi.fn>;
    metricsByGameIds: ReturnType<typeof vi.fn>;
    findDisplayAssetsByGameIds: ReturnType<typeof vi.fn>;
    findAssetByStorageKeyInOrg: ReturnType<typeof vi.fn>;
    findAssetByIdInOrg: ReturnType<typeof vi.fn>;
    findCurrentAssetInOrg: ReturnType<typeof vi.fn>;
    createAssetInOrg: ReturnType<typeof vi.fn>;
    retirePreviousUniqueAssets: ReturnType<typeof vi.fn>;
    softDeleteAssetInOrg: ReturnType<typeof vi.fn>;
  };
  let storage: {
    createUploadUrl: ReturnType<typeof vi.fn>;
    createDownloadUrl: ReturnType<typeof vi.fn>;
    exists: ReturnType<typeof vi.fn>;
    stat: ReturnType<typeof vi.fn>;
    remove: ReturnType<typeof vi.fn>;
    healthCheck: ReturnType<typeof vi.fn>;
  };
  let chatRealtime: { revokeGameChannels: ReturnType<typeof vi.fn> };
  let service: GamesService;
  let req: Request;

  beforeEach(() => {
    repo = {
      listInOrg: vi.fn(),
      listFilteredInOrg: vi.fn(),
      getByIdInOrgOrThrow: vi.fn(),
      findByIdInOrg: vi.fn(),
      findBySlugInOrg: vi.fn(),
      createInOrg: vi.fn(),
      updateByIdInOrg: vi.fn(),
      softDeleteByIdInOrg: vi.fn(),
      metricsByGameIds: vi.fn().mockResolvedValue(new Map([[GAME_ID, { ...EMPTY_GAME_METRICS }]])),
      findDisplayAssetsByGameIds: vi
        .fn()
        .mockResolvedValue(
          new Map([[GAME_ID, { cover: null, banner: null, logo: null, icon: null }]]),
        ),
      findAssetByStorageKeyInOrg: vi.fn().mockResolvedValue(null),
      findAssetByIdInOrg: vi.fn(),
      findCurrentAssetInOrg: vi.fn(),
      createAssetInOrg: vi.fn(),
      retirePreviousUniqueAssets: vi.fn().mockResolvedValue([]),
      softDeleteAssetInOrg: vi.fn(),
    };
    storage = {
      createUploadUrl: vi.fn().mockResolvedValue('https://minio.local/put'),
      createDownloadUrl: vi.fn().mockResolvedValue('https://minio.local/get'),
      exists: vi.fn(),
      stat: vi.fn(),
      remove: vi.fn().mockResolvedValue(undefined),
      healthCheck: vi.fn(),
    };
    chatRealtime = { revokeGameChannels: vi.fn().mockResolvedValue(undefined) };
    service = new GamesService(
      repo as unknown as GamesRepository,
      storage as unknown as StoragePort,
      { invalidate: vi.fn().mockResolvedValue(undefined) } as unknown as DashboardKpiCache,
      chatRealtime as unknown as ChatRealtimeService,
    );
    req = {} as Request;
  });

  describe('chat access (I-07)', () => {
    it('evicts other orgs from the chat rooms when an active game goes back to draft', async () => {
      repo.getByIdInOrgOrThrow.mockResolvedValue(makeRow({ status: 'active' }));
      repo.updateByIdInOrg.mockResolvedValue(makeRow({ status: 'draft' }));

      await service.update(ORG, GAME_ID, { status: 'draft' }, req);

      expect(chatRealtime.revokeGameChannels).toHaveBeenCalledWith(GAME_ID, ORG);
    });

    it('leaves the chat alone when the status does not leave the catalog', async () => {
      repo.getByIdInOrgOrThrow.mockResolvedValue(makeRow({ status: 'active' }));
      repo.updateByIdInOrg.mockResolvedValue(makeRow({ status: 'active', title: 'Novo' }));

      await service.update(ORG, GAME_ID, { title: 'Novo' }, req);

      expect(chatRealtime.revokeGameChannels).not.toHaveBeenCalled();
    });

    it('evicts everyone from the chat rooms of a deleted game', async () => {
      repo.getByIdInOrgOrThrow.mockResolvedValue(makeRow({ status: 'active' }));
      repo.softDeleteByIdInOrg.mockResolvedValue(undefined);

      await service.remove(ORG, GAME_ID, req);

      expect(chatRealtime.revokeGameChannels).toHaveBeenCalledWith(GAME_ID, null);
    });
  });

  describe('existsInOrg', () => {
    it('is true when the game exists in the org (ARC-01: how other modules check a gameId)', async () => {
      repo.findByIdInOrg.mockResolvedValue(makeRow());
      await expect(service.existsInOrg(ORG, GAME_ID)).resolves.toBe(true);
      expect(repo.findByIdInOrg).toHaveBeenCalledWith(ORG, GAME_ID);
    });

    it('is false when the game is missing or belongs to another org', async () => {
      repo.findByIdInOrg.mockResolvedValue(null);
      await expect(service.existsInOrg(ORG, GAME_ID)).resolves.toBe(false);
    });
  });

  it('derives a kebab-case slug from the title when none is given', async () => {
    repo.findBySlugInOrg.mockResolvedValue(null);
    repo.createInOrg.mockImplementation((_org: string, values: Partial<GameRow>) =>
      Promise.resolve(makeRow({ ...values, id: 'x' } as Partial<GameRow>)),
    );

    await service.create(ORG, { title: 'Hollow Keep II' }, req);

    expect(repo.createInOrg).toHaveBeenCalledWith(
      ORG,
      expect.objectContaining({ slug: 'hollow-keep-ii' }),
    );
  });

  it('rejects a duplicate slug with a conflict', async () => {
    repo.findBySlugInOrg.mockResolvedValue(makeRow());
    await expect(service.create(ORG, { title: 'Nebula Drift' }, req)).rejects.toMatchObject({
      status: 409,
    });
    expect(repo.createInOrg).not.toHaveBeenCalled();
  });

  it('records a game.created audit intent on creation (Tela 20)', async () => {
    repo.findBySlugInOrg.mockResolvedValue(null);
    repo.createInOrg.mockResolvedValue(makeRow({ id: 'new-id', slug: 'aurora' }));

    await service.create(ORG, { title: 'Aurora', slug: 'aurora' }, req);

    const drafts = drainAuditDrafts(req);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      action: 'game.created',
      entity: 'games',
      entityId: 'new-id',
    });
  });

  it('propagates the repository 404 for a missing game', async () => {
    repo.getByIdInOrgOrThrow.mockRejectedValue(Object.assign(new Error('nf'), { status: 404 }));
    await expect(service.get(ORG, 'missing')).rejects.toMatchObject({ status: 404 });
  });

  it('maps a row to the public view with ISO timestamps, metrics and image urls', async () => {
    repo.getByIdInOrgOrThrow.mockResolvedValue(makeRow());
    const view = await service.get(ORG, 'id');
    expect(view.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(view).not.toHaveProperty('deletedAt');
    expect(view.metrics).toEqual(EMPTY_GAME_METRICS);
    expect(view.coverUrl).toBeNull();
    expect(view.bannerUrl).toBeNull();
  });

  it('forwards q and status to the filtered list', async () => {
    repo.listFilteredInOrg.mockResolvedValue({ data: [makeRow()], nextCursor: null });
    const page = await service.list(ORG, { limit: 20, q: 'nebula', status: 'active' });
    expect(repo.listFilteredInOrg).toHaveBeenCalledWith(ORG, {
      limit: 20,
      q: 'nebula',
      status: 'active',
    });
    expect(page.data[0].metrics.testsTotal).toBe(0);
  });

  it('issues a scoped storage key and never proxies the file', async () => {
    repo.getByIdInOrgOrThrow.mockResolvedValue(makeRow());
    const result = await service.createAssetUploadUrl(ORG, GAME_ID, {
      kind: 'cover',
      contentType: 'image/png',
      sizeBytes: 1024,
      fileName: 'capa.png',
    });

    expect(result.uploadUrl).toBe('https://minio.local/put');
    expect(result.maxSizeBytes).toBe(MAX_GAME_ASSET_BYTES);
    expect(result.storageKey).toMatch(
      new RegExp(`^orgs/${ORG}/games/${GAME_ID}/assets/cover/[0-9a-f-]+\\.png$`),
    );
    expect(storage.createUploadUrl).toHaveBeenCalledWith(
      result.storageKey,
      'image/png',
      1024,
      expect.any(Number),
    );
  });

  it('refuses to confirm when the object is missing from storage', async () => {
    repo.getByIdInOrgOrThrow.mockResolvedValue(makeRow());
    storage.stat.mockResolvedValue(null);
    const storageKey = `orgs/${ORG}/games/${GAME_ID}/assets/cover/01920000-0000-7000-8000-0000000000aa.png`;

    await expect(
      service.confirmAsset(ORG, GAME_ID, { kind: 'cover', storageKey }),
    ).rejects.toMatchObject({ status: 422 });
    expect(repo.createAssetInOrg).not.toHaveBeenCalled();
  });

  it('refuses a storageKey that does not belong to the game', async () => {
    repo.getByIdInOrgOrThrow.mockResolvedValue(makeRow());
    await expect(
      service.confirmAsset(ORG, GAME_ID, {
        kind: 'cover',
        storageKey: 'orgs/other/games/other/assets/cover/x.png',
      }),
    ).rejects.toMatchObject({ status: 422 });
    expect(storage.stat).not.toHaveBeenCalled();
  });

  it('deletes the object from storage when its content type is not allowed (SEC-06)', async () => {
    repo.getByIdInOrgOrThrow.mockResolvedValue(makeRow());
    storage.stat.mockResolvedValue({ contentType: 'image/gif', sizeBytes: 128 });
    const storageKey = `orgs/${ORG}/games/${GAME_ID}/assets/cover/01920000-0000-7000-8000-0000000000ac.png`;

    await expect(
      service.confirmAsset(ORG, GAME_ID, { kind: 'cover', storageKey }),
    ).rejects.toMatchObject({ status: 422 });

    expect(storage.remove).toHaveBeenCalledWith(storageKey);
    expect(repo.createAssetInOrg).not.toHaveBeenCalled();
  });

  it('deletes the oversized object from storage before rejecting it (SEC-06)', async () => {
    repo.getByIdInOrgOrThrow.mockResolvedValue(makeRow());
    storage.stat.mockResolvedValue({
      contentType: 'image/png',
      sizeBytes: MAX_GAME_ASSET_BYTES + 1,
    });
    const storageKey = `orgs/${ORG}/games/${GAME_ID}/assets/cover/01920000-0000-7000-8000-0000000000ad.png`;

    await expect(
      service.confirmAsset(ORG, GAME_ID, { kind: 'cover', storageKey }),
    ).rejects.toMatchObject({ status: 422 });

    expect(storage.remove).toHaveBeenCalledWith(storageKey);
    expect(repo.createAssetInOrg).not.toHaveBeenCalled();
  });

  it('confirms an uploaded object and retires the previous cover', async () => {
    const asset = makeAsset();
    const previous = makeAsset({
      id: '01920000-0000-7000-8000-0000000000ab',
      storageKey: `orgs/${ORG}/games/${GAME_ID}/assets/cover/old.png`,
    });
    repo.getByIdInOrgOrThrow.mockResolvedValue(makeRow());
    storage.stat.mockResolvedValue({ contentType: 'image/png', sizeBytes: 128 });
    repo.createAssetInOrg.mockResolvedValue(asset);
    repo.retirePreviousUniqueAssets.mockResolvedValue([previous]);

    const view = await service.confirmAsset(ORG, GAME_ID, {
      kind: 'cover',
      storageKey: asset.storageKey,
    });

    expect(view.id).toBe(asset.id);
    expect(view.url).toBe('https://minio.local/get');
    expect(repo.retirePreviousUniqueAssets).toHaveBeenCalledWith(ORG, GAME_ID, 'cover', asset.id);
    expect(storage.remove).toHaveBeenCalledWith(previous.storageKey);
  });

  it('returns the existing asset when confirm is repeated', async () => {
    const asset = makeAsset();
    repo.getByIdInOrgOrThrow.mockResolvedValue(makeRow());
    repo.findAssetByStorageKeyInOrg.mockResolvedValue(asset);

    const view = await service.confirmAsset(ORG, GAME_ID, {
      kind: 'cover',
      storageKey: asset.storageKey,
    });

    expect(view.id).toBe(asset.id);
    expect(repo.createAssetInOrg).not.toHaveBeenCalled();
  });

  describe('removeCurrentAsset', () => {
    it('soft-deletes the current cover and removes it from storage', async () => {
      repo.findCurrentAssetInOrg.mockResolvedValue({ id: 'a1', storageKey: 'k1' });
      repo.softDeleteAssetInOrg.mockResolvedValue({ id: 'a1', storageKey: 'k1' });

      await service.removeCurrentAsset(ORG, GAME_ID, 'cover');

      expect(repo.softDeleteAssetInOrg).toHaveBeenCalledWith(ORG, GAME_ID, 'a1');
      expect(storage.remove).toHaveBeenCalledWith('k1');
    });

    it('404s when there is no current asset or the kind is screenshot', async () => {
      repo.findCurrentAssetInOrg.mockResolvedValue(null);
      await expect(service.removeCurrentAsset(ORG, GAME_ID, 'cover')).rejects.toBeInstanceOf(
        AppException,
      );
      await expect(service.removeCurrentAsset(ORG, GAME_ID, 'screenshot')).rejects.toBeInstanceOf(
        AppException,
      );
    });
  });

  describe('summary', () => {
    it('marks an active game available and a draft one unavailable', async () => {
      repo.getByIdInOrgOrThrow.mockResolvedValue(makeRow({ status: 'active' }));
      const active = await service.summary(ORG, GAME_ID, 'owner');
      expect(active.availability).toBe('available');

      repo.getByIdInOrgOrThrow.mockResolvedValue(makeRow({ status: 'draft' }));
      const draft = await service.summary(ORG, GAME_ID, 'owner');
      expect(draft.availability).toBe('unavailable');
    });

    it('sets canEdit from the caller role — studio+ true, player false', async () => {
      repo.getByIdInOrgOrThrow.mockResolvedValue(makeRow());

      expect((await service.summary(ORG, GAME_ID, 'studio')).canEdit).toBe(true);
      expect((await service.summary(ORG, GAME_ID, 'player')).canEdit).toBe(false);
    });

    it('embeds the full game view and its metrics', async () => {
      repo.getByIdInOrgOrThrow.mockResolvedValue(makeRow());
      const result = await service.summary(ORG, GAME_ID, 'owner');

      expect(result.game.id).toBe(GAME_ID);
      expect(result.metrics).toEqual(EMPTY_GAME_METRICS);
    });
  });

  describe('specs', () => {
    it('returns the empty stub shape once the game is confirmed to exist', async () => {
      repo.getByIdInOrgOrThrow.mockResolvedValue(makeRow());
      const result = await service.specs(ORG, GAME_ID);
      expect(result).toEqual(EMPTY_GAME_SPECS);
    });

    it('propagates the repository 404 for a missing game', async () => {
      repo.getByIdInOrgOrThrow.mockRejectedValue(Object.assign(new Error('nf'), { status: 404 }));
      await expect(service.specs(ORG, 'missing')).rejects.toMatchObject({ status: 404 });
    });
  });
});
