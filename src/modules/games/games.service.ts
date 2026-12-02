import { Inject, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import type { GameAssetRow } from '../../infra/database/schema/game-assets';
import type { GameRow, NewGameRow } from '../../infra/database/schema/games';
import { newId } from '../../infra/database/schema/_helpers';
import { ChatRealtimeService } from '../chat/chat.realtime';
import { DashboardKpiCache } from '../../infra/redis/dashboard-kpi-cache';
import { recordAudit } from '../../shared/audit/audit-context';
import { AppException } from '../../shared/errors/app.exception';
import type { Page } from '../../shared/pagination/pagination';
import { STORAGE_PORT, type StoragePort } from '../../shared/ports/storage.port';
import { STUDIO_ROLES, type RoleValue } from '../../shared/auth/roles';
import { slugify } from '../../shared/util/slugify';
import {
  ASSET_UPLOAD_TTL_SECONDS,
  EMPTY_GAME_METRICS,
  MAX_GAME_ASSET_BYTES,
  gameSpecsOf,
  type AssetKind,
  type AssetUploadUrlRequest,
  type ConfirmAssetRequest,
  type CreateGameDto,
  type GameAssetView,
  type GameListQuery,
  type GameMetricsView,
  type GameSpecsView,
  type GameSummaryView,
  type GameView,
  type UpdateGameDto,
  type AssetUploadUrlResponse,
} from './dto/game.dto';
import { GamesRepository } from './games.repository';

const ASSET_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

const ALLOWED_CONTENT_TYPES = new Set(Object.keys(ASSET_EXT));

@Injectable()
export class GamesService {
  constructor(
    private readonly repo: GamesRepository,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    private readonly dashboardKpis: DashboardKpiCache,
    private readonly chatRealtime: ChatRealtimeService,
  ) {}

  /**
   * Cross-org existence check for content that isn't tenancy-scoped (M13
   * community/reviews). Returns only what a caller from another org may
   * legitimately learn — id/organizationId/status — never the full `GameView`.
   */
  async existsAnyOrg(id: string): Promise<{ id: string; organizationId: string; status: string }> {
    const row = await this.repo.findByIdAnyOrg(id);
    if (!row) throw AppException.notFound();
    return { id: row.id, organizationId: row.organizationId, status: row.status };
  }
  /**
   * Cross-org listing for the player feed (ORB-M8-02) — thin pass-through to
   * the repository, kept here (not exposed directly) for the same reason
   * `existsAnyOrg`/`getAnyOrg` are: other modules reach `games` through this
   * service's façade, never through `GamesRepository` directly.
   */
  async listActiveAnyOrg(limit: number) {
    return this.repo.listActiveAnyOrg(limit);
  }

  /** Org-scoped existence check — lets other modules (e.g. `tests`) validate a `gameId` without reaching into the `games` table directly. */
  async existsInOrg(organizationId: string, id: string): Promise<boolean> {
    const row = await this.repo.findByIdInOrg(organizationId, id);
    return row !== null;
  }

  /**
   * Cross-org read of the full `GameView`, for player-facing embeds (e.g.
   * `participations`' session summary) that have no organization scope of
   * their own — same reasoning as `existsAnyOrg`, but returning the whole
   * view instead of the minimal existence tuple. `includeDeleted` is for a
   * session the player already started: deleting the game must not lock them
   * out of finishing it or answering its form.
   */
  async getAnyOrg(id: string, options: { includeDeleted?: boolean } = {}): Promise<GameView> {
    const row = await this.repo.findByIdAnyOrg(id, options);
    if (!row) throw AppException.notFound();
    const [view] = await this.toViews(row.organizationId, [row]);
    return view;
  }

  async list(organizationId: string, query: GameListQuery): Promise<Page<GameView>> {
    const page = await this.repo.listFilteredInOrg(organizationId, query);
    const views = await this.toViews(organizationId, page.data);
    return { data: views, nextCursor: page.nextCursor };
  }

  async get(organizationId: string, id: string): Promise<GameView> {
    const row = await this.repo.getByIdInOrgOrThrow(organizationId, id);
    const [view] = await this.toViews(organizationId, [row]);
    return view;
  }

  /**
   * Tela 05 header + indicators. `availability` mirrors the game's own
   * status until M5 (tests) exists to drive it for real — a draft/archived
   * game has nothing playable regardless of test state anyway.
   * `canEdit` (RN-03) reflects the caller's role: the project has no
   * per-user permission system (DECISIONS.md §3), so studio+ is the whole
   * of "can edit" here.
   */
  async summary(
    organizationId: string,
    id: string,
    callerRole: RoleValue,
  ): Promise<GameSummaryView> {
    const game = await this.get(organizationId, id);
    return {
      game,
      availability: game.status === 'active' ? 'available' : 'unavailable',
      metrics: game.metrics,
      canEdit: STUDIO_ROLES.includes(callerRole),
    };
  }

  /** Plataformas e idiomas persistidos; requisitos seguem vazios (ver `gameSpecsOf`). */
  async specs(organizationId: string, id: string): Promise<GameSpecsView> {
    const row = await this.repo.getByIdInOrgOrThrow(organizationId, id);
    return gameSpecsOf({
      supportedPlatforms: row.supportedPlatforms as GameView['supportedPlatforms'],
      languages: row.languages,
    });
  }

  async create(organizationId: string, dto: CreateGameDto, req: Request): Promise<GameView> {
    const slug = dto.slug ?? slugify(dto.title);
    const existing = await this.repo.findBySlugInOrg(organizationId, slug);
    if (existing) {
      throw AppException.conflict(`Já existe um jogo com o slug "${slug}"`);
    }

    const row = await this.repo
      .createInOrg(organizationId, {
        title: dto.title,
        slug,
        description: dto.description ?? null,
        genre: dto.genre ?? summarize(dto.genres),
        platform: dto.platform ?? summarize(dto.supportedPlatforms),
        ...catalogColumns(dto),
        status: dto.status ?? 'draft',
      })
      .catch(rethrowSlugTaken(slug));
    await this.dashboardKpis.invalidate(organizationId);

    const view = toView(
      row,
      { coverUrl: null, bannerUrl: null, logoUrl: null, iconUrl: null },
      { ...EMPTY_GAME_METRICS },
    );
    recordAudit(req, {
      action: 'game.created',
      entity: 'games',
      entityId: row.id,
      before: null,
      after: view,
    });
    return view;
  }

  async update(
    organizationId: string,
    id: string,
    dto: UpdateGameDto,
    req: Request,
  ): Promise<GameView> {
    const before = await this.repo.getByIdInOrgOrThrow(organizationId, id);

    if (dto.slug && dto.slug !== before.slug) {
      const clash = await this.repo.findBySlugInOrg(organizationId, dto.slug);
      if (clash && clash.id !== id) {
        throw AppException.conflict(`Já existe um jogo com o slug "${dto.slug}"`);
      }
    }

    const updated = await this.repo
      .updateByIdInOrg(organizationId, id, {
        ...(dto.title !== undefined ? { title: dto.title } : {}),
        ...(dto.slug !== undefined ? { slug: dto.slug } : {}),
        ...(dto.description !== undefined ? { description: dto.description } : {}),
        ...(dto.genre !== undefined ? { genre: dto.genre } : {}),
        ...(dto.platform !== undefined ? { platform: dto.platform } : {}),
        ...(dto.genre === undefined && dto.genres !== undefined
          ? { genre: summarize(dto.genres) }
          : {}),
        ...(dto.platform === undefined && dto.supportedPlatforms !== undefined
          ? { platform: summarize(dto.supportedPlatforms) }
          : {}),
        ...catalogColumns(dto),
        ...(dto.status !== undefined ? { status: dto.status } : {}),
      })
      .catch(rethrowSlugTaken(dto.slug ?? before.slug));

    // Out of the catalog (draft, archived): its chat is the studio's again, so
    // sockets from other orgs leave its rooms now, not when their token expires.
    if (before.status === 'active' && updated.status !== 'active') {
      await this.chatRealtime.revokeGameChannels(id, organizationId);
    }

    const [beforeView, afterView] = await Promise.all([
      this.toViews(organizationId, [before]),
      this.toViews(organizationId, [updated]),
    ]);

    recordAudit(req, {
      action: 'game.updated',
      entity: 'games',
      entityId: id,
      before: beforeView[0],
      after: afterView[0],
    });
    return afterView[0];
  }

  async remove(organizationId: string, id: string, req: Request): Promise<void> {
    const before = await this.repo.getByIdInOrgOrThrow(organizationId, id);
    await this.repo.softDeleteByIdInOrg(organizationId, id);
    await this.dashboardKpis.invalidate(organizationId);
    await this.chatRealtime.revokeGameChannels(id, null);
    const [beforeView] = await this.toViews(organizationId, [before]);
    recordAudit(req, {
      action: 'game.deleted',
      entity: 'games',
      entityId: id,
      before: beforeView,
      after: null,
    });
  }

  /**
   * RN-05 (Tela 04): validate type/size, then hand the client a presigned PUT.
   * The API never proxies the bytes.
   */
  async createAssetUploadUrl(
    organizationId: string,
    gameId: string,
    dto: AssetUploadUrlRequest,
  ): Promise<AssetUploadUrlResponse> {
    await this.repo.getByIdInOrgOrThrow(organizationId, gameId);

    const ext = ASSET_EXT[dto.contentType];
    const assetId = newId();
    const storageKey = buildAssetStorageKey(organizationId, gameId, dto.kind, assetId, ext);
    const uploadUrl = await this.storage.createUploadUrl(
      storageKey,
      dto.contentType,
      dto.sizeBytes,
      ASSET_UPLOAD_TTL_SECONDS,
    );

    return {
      uploadUrl,
      storageKey,
      expiresAt: new Date(Date.now() + ASSET_UPLOAD_TTL_SECONDS * 1000).toISOString(),
      maxSizeBytes: MAX_GAME_ASSET_BYTES,
    };
  }

  /**
   * Confirm only after the object is actually in storage. A failed PUT must
   * not create a `game_assets` row.
   */
  async confirmAsset(
    organizationId: string,
    gameId: string,
    dto: ConfirmAssetRequest,
  ): Promise<GameAssetView> {
    await this.repo.getByIdInOrgOrThrow(organizationId, gameId);

    if (!storageKeyBelongsToGame(dto.storageKey, organizationId, gameId, dto.kind)) {
      throw AppException.validation('storageKey não pertence a este jogo', {
        storageKey: 'Chave de storage inválida para este jogo',
      });
    }

    const already = await this.repo.findAssetByStorageKeyInOrg(organizationId, dto.storageKey);
    if (already && already.gameId === gameId) {
      return this.toAssetView(already);
    }

    const meta = await this.storage.stat(dto.storageKey);
    if (!meta) {
      throw AppException.validation('Objeto ausente no storage', {
        storageKey: 'Upload não encontrado — envie o arquivo antes de confirmar',
      });
    }
    if (meta.contentType && !ALLOWED_CONTENT_TYPES.has(meta.contentType)) {
      // Reject without leaving the object behind (SEC-06).
      await this.storage.remove(dto.storageKey).catch(() => undefined);
      throw AppException.validation('Formato de imagem inválido', {
        contentType: 'Use PNG, JPEG ou WebP',
      });
    }
    if (meta.sizeBytes < 1 || meta.sizeBytes > MAX_GAME_ASSET_BYTES) {
      await this.storage.remove(dto.storageKey).catch(() => undefined);
      throw AppException.validation('Tamanho de imagem inválido', {
        sizeBytes: `Tamanho deve ficar entre 1 e ${MAX_GAME_ASSET_BYTES} bytes`,
      });
    }

    const row = await this.repo.createAssetInOrg(organizationId, {
      gameId,
      kind: dto.kind,
      storageKey: dto.storageKey,
      contentType: meta.contentType ?? contentTypeFromKey(dto.storageKey),
      sizeBytes: meta.sizeBytes,
    });

    const retired = await this.repo.retirePreviousUniqueAssets(
      organizationId,
      gameId,
      dto.kind,
      row.id,
    );
    await Promise.all(
      retired.map((old) => this.storage.remove(old.storageKey).catch(() => undefined)),
    );

    return this.toAssetView(row);
  }

  async removeAsset(organizationId: string, gameId: string, assetId: string): Promise<void> {
    await this.repo.getByIdInOrgOrThrow(organizationId, gameId);
    const existing = await this.repo.findAssetByIdInOrg(organizationId, gameId, assetId);
    if (!existing) throw AppException.notFound();

    const deleted = await this.repo.softDeleteAssetInOrg(organizationId, gameId, assetId);
    await this.storage.remove(deleted.storageKey).catch(() => undefined);
  }

  /** Removes the current cover/banner/logo/icon (screenshots are removed by id). */
  async removeCurrentAsset(organizationId: string, gameId: string, kind: AssetKind): Promise<void> {
    await this.repo.getByIdInOrgOrThrow(organizationId, gameId);
    if (kind === 'screenshot') throw AppException.notFound();
    const current = await this.repo.findCurrentAssetInOrg(organizationId, gameId, kind);
    if (!current) throw AppException.notFound();

    const deleted = await this.repo.softDeleteAssetInOrg(organizationId, gameId, current.id);
    await this.storage.remove(deleted.storageKey).catch(() => undefined);
  }

  private async toViews(organizationId: string, rows: GameRow[]): Promise<GameView[]> {
    const ids = rows.map((r) => r.id);
    const [metrics, assets] = await Promise.all([
      this.repo.metricsByGameIds(organizationId, ids),
      this.repo.findDisplayAssetsByGameIds(organizationId, ids),
    ]);

    return Promise.all(
      rows.map(async (row) => {
        const set = assets.get(row.id) ?? { cover: null, banner: null, logo: null, icon: null };
        const [coverUrl, bannerUrl, logoUrl, iconUrl] = await Promise.all([
          this.signedOrNull(set.cover),
          this.signedOrNull(set.banner),
          this.signedOrNull(set.logo),
          this.signedOrNull(set.icon),
        ]);
        return toView(
          row,
          { coverUrl, bannerUrl, logoUrl, iconUrl },
          metrics.get(row.id) ?? { ...EMPTY_GAME_METRICS },
        );
      }),
    );
  }

  private async toAssetView(row: GameAssetRow): Promise<GameAssetView> {
    const url = await this.storage.createDownloadUrl(row.storageKey);
    return {
      id: row.id,
      kind: row.kind,
      url,
      contentType: row.contentType,
      sizeBytes: row.sizeBytes,
      createdAt: row.createdAt.toISOString(),
    };
  }

  private async signedOrNull(asset: GameAssetRow | null): Promise<string | null> {
    if (!asset) return null;
    try {
      return await this.storage.createDownloadUrl(asset.storageKey);
    } catch {
      return null;
    }
  }
}

type GameImageUrls = Pick<GameView, 'coverUrl' | 'bannerUrl' | 'logoUrl' | 'iconUrl'>;

/** Resumo textual dos arrays do cadastro, mantido nas colunas legadas `genre`/`platform`. */
function summarize(values: string[] | undefined): string | null {
  return values && values.length > 0 ? values.join(', ') : null;
}

/** Campos de catálogo da Tela 04 que mapeiam 1:1 para colunas de `games`. */
function catalogColumns(
  dto: CreateGameDto | UpdateGameDto,
): Partial<
  Pick<
    NewGameRow,
    | 'tagline'
    | 'genres'
    | 'subgenres'
    | 'supportedPlatforms'
    | 'gameModes'
    | 'engine'
    | 'developmentStage'
    | 'ageRating'
    | 'languages'
    | 'trailerUrl'
  >
> {
  return {
    ...(dto.tagline !== undefined ? { tagline: dto.tagline || null } : {}),
    ...(dto.genres !== undefined ? { genres: dto.genres } : {}),
    ...(dto.subgenres !== undefined ? { subgenres: dto.subgenres } : {}),
    ...(dto.supportedPlatforms !== undefined ? { supportedPlatforms: dto.supportedPlatforms } : {}),
    ...(dto.gameModes !== undefined ? { gameModes: dto.gameModes } : {}),
    ...(dto.engine !== undefined ? { engine: dto.engine || null } : {}),
    ...(dto.developmentStage !== undefined ? { developmentStage: dto.developmentStage } : {}),
    ...(dto.ageRating !== undefined ? { ageRating: dto.ageRating } : {}),
    ...(dto.languages !== undefined ? { languages: dto.languages } : {}),
    ...(dto.trailerUrl !== undefined ? { trailerUrl: dto.trailerUrl } : {}),
  };
}

function toView(row: GameRow, images: GameImageUrls, metrics: GameMetricsView): GameView {
  return {
    id: row.id,
    organizationId: row.organizationId,
    title: row.title,
    slug: row.slug,
    description: row.description,
    genre: row.genre,
    platform: row.platform,
    tagline: row.tagline,
    genres: row.genres,
    subgenres: row.subgenres,
    supportedPlatforms: row.supportedPlatforms as GameView['supportedPlatforms'],
    gameModes: row.gameModes as GameView['gameModes'],
    engine: row.engine,
    developmentStage: row.developmentStage as GameView['developmentStage'],
    ageRating: row.ageRating as GameView['ageRating'],
    languages: row.languages,
    trailerUrl: row.trailerUrl,
    status: row.status,
    ...images,
    metrics,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function buildAssetStorageKey(
  organizationId: string,
  gameId: string,
  kind: AssetKind,
  assetId: string,
  ext: string,
): string {
  return `orgs/${organizationId}/games/${gameId}/assets/${kind}/${assetId}.${ext}`;
}

const STORAGE_KEY_RE =
  /^orgs\/([0-9a-f-]{36})\/games\/([0-9a-f-]{36})\/assets\/(cover|banner|screenshot|logo|icon)\/([0-9a-f-]{36})\.(png|jpg|webp)$/i;

function storageKeyBelongsToGame(
  storageKey: string,
  organizationId: string,
  gameId: string,
  kind: AssetKind,
): boolean {
  const match = storageKey.match(STORAGE_KEY_RE);
  if (!match) return false;
  return match[1] === organizationId && match[2] === gameId && match[3] === kind;
}

function contentTypeFromKey(storageKey: string): string | null {
  if (storageKey.endsWith('.png')) return 'image/png';
  if (storageKey.endsWith('.jpg') || storageKey.endsWith('.jpeg')) return 'image/jpeg';
  if (storageKey.endsWith('.webp')) return 'image/webp';
  return null;
}

/**
 * The lookups above skip deleted games, but `games_org_slug_unique` doesn't:
 * the slug of a deleted game (or one taken by a concurrent create) reached
 * the insert as a 23505 and came back as a 500 instead of a 409.
 */
function rethrowSlugTaken(slug: string) {
  return (err: unknown): never => {
    const code = (err as { code?: string } | null)?.code;
    const causeCode = (err as { cause?: { code?: string } } | null)?.cause?.code;
    if (code === '23505' || causeCode === '23505') {
      throw AppException.conflict(`Já existe um jogo com o slug "${slug}"`);
    }
    throw err;
  };
}
