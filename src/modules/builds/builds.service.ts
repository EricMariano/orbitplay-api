import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import type { Readable } from 'node:stream';
import type { BuildRow } from '../../infra/database/schema/tests';
import { REDIS_CLIENT } from '../../infra/redis/redis.module';
import { AppException } from '../../shared/errors/app.exception';
import { STORAGE_PORT, type StoragePort } from '../../shared/ports/storage.port';
import { webBuildPrefix } from '../tests/storage-key';
import type { BuildView } from '../tests/dto/test.dto';
import { toBuildView } from './build-view.mapper';
import { BuildsRepository } from './builds.repository';
import {
  BUILD_DOWNLOAD_TTL_SECONDS,
  type CompatibilityQuery,
  type CompatibilityReport,
  type DownloadUrlQuery,
  type DownloadUrlResponse,
  type PlayLink,
} from './dto/build.dto';
import {
  contentTypeFor,
  normalizeWebPath,
  signPlayToken,
  verifyPlayToken,
  WEB_BUILD_ENTRY_FILE,
} from './web-build';

export interface PlayFile {
  stream: Readable;
  contentType: string;
  sizeBytes: number;
}

/** Playable build id → its files' prefix, for the play route. */
const PLAY_BUILD_CACHE_PREFIX = 'play-build:';
const PLAY_BUILD_CACHE_TTL_SECONDS = 60;

@Injectable()
export class BuildsService {
  constructor(
    private readonly repo: BuildsRepository,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    private readonly config: ConfigService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async get(organizationId: string, id: string): Promise<BuildView> {
    const build = await this.repo.getByIdInOrgOrThrow(organizationId, id);
    const steps = await this.repo.findValidationSteps(build.id);
    return toBuildView({ build, steps });
  }

  /**
   * RN-03/RN-05 (Telas 14/15): incompatible is a normal `200` with
   * `compatible: false` + readable reasons, never an error. `os`/`arch` are
   * accepted (per the design contract) but not matched against anything —
   * `builds` stores no OS/arch data, only `platform` (DECISIONS.md §3).
   * The build's org and its testers may ask (the player tutorial does); a
   * tester outside the org only learns that it isn't ready — never why (see
   * `unreadyReason`). Anyone else gets the 404 of a build that doesn't exist.
   */
  async checkCompatibility(
    callerOrganizationId: string,
    userId: string,
    id: string,
    query: CompatibilityQuery,
  ): Promise<CompatibilityReport> {
    const build = await this.findVisibleOrThrow(id, userId, callerOrganizationId);
    const reasons: string[] = [];

    if (build.status !== 'validated') {
      reasons.push(unreadyReason(build, callerOrganizationId));
    }
    if (build.platform && build.platform !== query.platform) {
      reasons.push(`Build disponível apenas para ${build.platform}`);
    }

    return {
      compatible: reasons.length === 0,
      reasons,
      supportedPlatforms: build.platform
        ? [build.platform as CompatibilityReport['supportedPlatforms'][number]]
        : [],
    };
  }

  /**
   * RN-03 (Tela 16): needs an active participation on the build's test — read
   * straight off `participations` since M8's application layer doesn't exist
   * yet (same pre-M8 pattern as `CommunityService.createReview`, DECISIONS.md
   * §3). The device-compatibility gate this route also declares (`409`) has
   * no per-request platform here (unlike `/compatibility`) and no persisted
   * device profile yet — that's M8's `PATCH /sessions/{id}/devices`. Until
   * then this route gates on build readiness only: an unvalidated build can't
   * be downloaded regardless of device, so `409` covers that case honestly
   * without inventing device data. Full device gating starts working once M8
   * exists, without needing to revisit this route (see DECISIONS.md §3).
   */
  async getDownloadUrl(
    userId: string,
    callerOrganizationId: string,
    id: string,
    query: DownloadUrlQuery,
  ): Promise<DownloadUrlResponse> {
    // Testers only, whatever the org; without a participation it's the same
    // 404 as a missing build, so the answer doesn't tell that it exists.
    const build = await this.findVisibleOrThrow(id, userId);
    if (build.status !== 'validated') {
      throw AppException.conflict(unreadyReason(build, callerOrganizationId));
    }

    const needsDownload = query.localVersion == null || query.localVersion !== build.version;
    const expiresAt = needsDownload
      ? new Date(Date.now() + BUILD_DOWNLOAD_TTL_SECONDS * 1000).toISOString()
      : null;
    const downloadUrl = needsDownload
      ? // The studio chose the upload's Content-Type: always hand it out as a file.
        await this.storage.createDownloadUrl(
          build.storageKey,
          BUILD_DOWNLOAD_TTL_SECONDS,
          build.fileName,
        )
      : null;

    return {
      needsDownload,
      downloadUrl,
      expiresAt,
      version: build.version,
      checksum: build.checksum,
      sizeBytes: build.sizeBytes,
      supportsRange: true,
    };
  }

  /**
   * Play link for the test's current build when it runs in the browser:
   * a validated `web` build whose files the worker unpacked. `null` for every
   * other build (the player downloads those). The caller already checked the
   * player may play this test (an active session of theirs).
   */
  async playLinkForTest(testId: string): Promise<PlayLink | null> {
    const latest = await this.repo.findLatestBuild(testId);
    const build = latest?.build;
    if (!build || build.status !== 'validated' || build.platform !== 'web') return null;
    const prefix = webBuildPrefix(build.organizationId, build.testId, build.id);
    if (!(await this.storage.exists(prefix + WEB_BUILD_ENTRY_FILE))) return null;
    const { token, expiresAt } = signPlayToken(this.playSecret(), build.id);
    return {
      path: `/builds/${build.id}/play/${token}/${WEB_BUILD_ENTRY_FILE}`,
      expiresAt: expiresAt.toISOString(),
    };
  }

  /**
   * One file of an unpacked web build, for the sandboxed iframe. Anything off
   * — bad/expired token, unknown or no-longer-valid build, path outside the
   * build — is the same `404`, so the route reveals nothing.
   */
  async openPlayFile(id: string, token: string, rawPath: string): Promise<PlayFile> {
    if (!verifyPlayToken(this.playSecret(), id, token)) throw AppException.notFound();
    const path = normalizeWebPath(rawPath.endsWith('/') ? rawPath + WEB_BUILD_ENTRY_FILE : rawPath);
    if (!path) throw AppException.notFound();
    const prefix = await this.playableWebPrefix(id);
    if (!prefix) throw AppException.notFound();
    const key = prefix + path;
    const meta = await this.storage.stat(key);
    if (!meta) throw AppException.notFound();
    return {
      stream: await this.storage.getObjectStream(key),
      contentType: contentTypeFor(path),
      sizeBytes: meta.sizeBytes,
    };
  }

  /**
   * Where a playable (validated, web) build keeps its files, or null. A game
   * asks for hundreds of files and each would cost a Postgres query, so the
   * answer is cached for a minute. Only playable builds are cached: `validated`
   * is final, and removing a build deletes its files, so a stale entry still
   * ends in 404. Without Redis the route asks Postgres, as before — it never
   * waits on a Redis that isn't connected.
   */
  private async playableWebPrefix(id: string): Promise<string | null> {
    const cacheKey = `${PLAY_BUILD_CACHE_PREFIX}${id}`;
    const useCache = this.redis.status === 'ready';
    const cached = useCache ? await this.redis.get(cacheKey).catch(() => null) : null;
    if (cached) return cached;

    const build = await this.repo.findByIdAnyOrg(id);
    if (!build || build.status !== 'validated' || build.platform !== 'web') return null;
    const prefix = webBuildPrefix(build.organizationId, build.testId, build.id);
    if (useCache) {
      await this.redis
        .set(cacheKey, prefix, 'EX', PLAY_BUILD_CACHE_TTL_SECONDS)
        .catch(() => undefined);
    }
    return prefix;
  }

  private playSecret(): string {
    // Dedicated key (B-01): not the JWT access secret, so rotating that one
    // doesn't kill live play links and a leak here can't touch sessions.
    return this.config.get<string>('builds.playTokenSecret')!;
  }

  /**
   * The build, if the caller may see it: someone with an active participation
   * in its test, or — when `orgId` is given — a member of the build's org.
   * Otherwise the same 404 as a build that doesn't exist (RN-01: cross-org is
   * 404, never 403), so the answer can't be used to find builds of other orgs.
   */
  private async findVisibleOrThrow(id: string, userId: string, orgId?: string): Promise<BuildRow> {
    const build = await this.repo.findByIdAnyOrg(id);
    if (!build) throw AppException.notFound();
    if (orgId !== undefined && build.organizationId === orgId) return build;
    if (await this.repo.hasActiveParticipation(build.testId, userId)) return build;
    throw AppException.notFound();
  }
}

/** What a caller outside the build's org is told — nothing about the build's state. */
const GENERIC_UNREADY_REASON = 'Build indisponível no momento';

/**
 * `failureReason` is the studio's own diagnostic — it can name the malware
 * signature the scanner found — and these routes read builds of any org
 * (`findByIdAnyOrg`). Only the owning org gets the details.
 */
function unreadyReason(build: BuildRow, callerOrganizationId: string): string {
  if (build.organizationId !== callerOrganizationId) return GENERIC_UNREADY_REASON;
  if (build.status === 'failed') return build.failureReason ?? 'Build falhou na validação';
  return 'Build ainda não validada';
}
