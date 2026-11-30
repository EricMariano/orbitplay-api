import type { Request } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameAccessRow } from '../../infra/database/schema/game-access';
import { drainAuditDrafts } from '../../shared/audit/audit-context';
import type { GamesService } from '../games/games.service';
import type { MemberView } from '../orgs/dto/org.dto';
import type { OrgsService } from '../orgs/orgs.service';
import type { AccessRepository, GroupRecord } from './access.repository';
import { AccessService } from './access.service';

const ORG = '01920000-0000-7000-8000-0000000000a1';
const GAME = '01920000-0000-7000-8000-0000000000d1';
const GROUP = '01920000-0000-7000-8000-0000000000e1';
const ALICE = '01920000-0000-7000-8000-0000000000c1';
const BOB = '01920000-0000-7000-8000-0000000000c2';

const member = (userId: string, over: Partial<MemberView> = {}): MemberView => ({
  userId,
  email: `${userId.slice(-2)}@studio.dev`,
  displayName: `Member ${userId.slice(-2)}`,
  role: 'studio',
  status: 'active',
  ...over,
});

const group = (over: Partial<GroupRecord> = {}): GroupRecord =>
  ({
    id: GROUP,
    organizationId: ORG,
    name: 'Arte',
    memberUserIds: [ALICE],
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    deletedAt: null,
    ...over,
  }) as GroupRecord;

const ALL = { manageAccess: true, editInfo: true, manageTests: false, viewReports: true };

describe('AccessService', () => {
  let repo: Record<
    | 'listGroups'
    | 'createGroup'
    | 'findGroupsByIds'
    | 'findGroupByName'
    | 'updateGroup'
    | 'softDeleteGroup'
    | 'listGameAccess'
    | 'replaceGameAccess',
    ReturnType<typeof vi.fn>
  >;
  let orgs: { findMembersByIds: ReturnType<typeof vi.fn> };
  let games: { existsInOrg: ReturnType<typeof vi.fn> };
  let service: AccessService;
  let req: Request;

  beforeEach(() => {
    repo = {
      listGroups: vi.fn().mockResolvedValue([]),
      createGroup: vi.fn(async (_org: string, name: string, ids: string[]) =>
        group({ name, memberUserIds: ids }),
      ),
      findGroupsByIds: vi.fn().mockResolvedValue([]),
      findGroupByName: vi.fn().mockResolvedValue(null),
      updateGroup: vi.fn(async (_org: string, _id: string, patch: { name?: string }) =>
        group({ name: patch.name ?? 'Arte' }),
      ),
      softDeleteGroup: vi.fn().mockResolvedValue(undefined),
      listGameAccess: vi.fn().mockResolvedValue([]),
      replaceGameAccess: vi.fn().mockResolvedValue(undefined),
    };
    orgs = {
      findMembersByIds: vi.fn(async (_org: string, ids: string[]) => ids.map((id) => member(id))),
    };
    games = { existsInOrg: vi.fn().mockResolvedValue(true) };
    service = new AccessService(
      repo as unknown as AccessRepository,
      orgs as unknown as OrgsService,
      games as unknown as GamesService,
    );
    req = {} as Request;
  });

  describe('groups', () => {
    it('creates a group once per member, and audits it', async () => {
      const view = await service.createGroup(
        ORG,
        { name: 'Arte', memberUserIds: [ALICE, ALICE, BOB] },
        req,
      );

      expect(repo.createGroup).toHaveBeenCalledWith(ORG, 'Arte', [ALICE, BOB]);
      expect(view).toMatchObject({ name: 'Arte', memberCount: 2 });
      expect(drainAuditDrafts(req)).toEqual([
        expect.objectContaining({ action: 'org.group.created', before: null, after: view }),
      ]);
    });

    it.each([
      ['not in the organization', [] as MemberView[]],
      ['disabled', [member(ALICE, { status: 'disabled' })]],
      ['a player', [member(ALICE, { role: 'player' })]],
    ])('refuses a member who is %s, writing nothing', async (_label, found) => {
      orgs.findMembersByIds.mockResolvedValue(found);

      await expect(
        service.createGroup(ORG, { name: 'Arte', memberUserIds: [ALICE] }, req),
      ).rejects.toMatchObject({
        status: 422,
        response: { fieldErrors: { memberUserIds: expect.any(String) } },
      });
      expect(repo.createGroup).not.toHaveBeenCalled();
      expect(drainAuditDrafts(req)).toHaveLength(0);
    });

    it('409s a name another group of the org already has', async () => {
      repo.findGroupByName.mockResolvedValue(group());

      await expect(
        service.createGroup(ORG, { name: 'Arte', memberUserIds: [] }, req),
      ).rejects.toMatchObject({
        status: 409,
      });
      expect(repo.createGroup).not.toHaveBeenCalled();
    });

    it('only checks the name when it changes, and audits before and after', async () => {
      repo.findGroupsByIds.mockResolvedValue([group()]);

      await service.updateGroup(ORG, GROUP, { name: 'Arte', memberUserIds: [BOB] }, req);
      expect(repo.findGroupByName).not.toHaveBeenCalled();

      await service.updateGroup(ORG, GROUP, { name: 'Áudio' }, req);
      expect(repo.findGroupByName).toHaveBeenCalledWith(ORG, 'Áudio');
      const [, renamed] = drainAuditDrafts(req);
      expect(renamed).toMatchObject({
        action: 'org.group.updated',
        before: { name: 'Arte' },
        after: { name: 'Áudio' },
      });
    });

    it('404s updating or removing a group the org does not have', async () => {
      await expect(service.updateGroup(ORG, GROUP, { name: 'X' }, req)).rejects.toMatchObject({
        status: 404,
      });
      await expect(service.removeGroup(ORG, GROUP, req)).rejects.toMatchObject({ status: 404 });
      expect(repo.updateGroup).not.toHaveBeenCalled();
      expect(repo.softDeleteGroup).not.toHaveBeenCalled();
    });

    it('soft-deletes a group and audits what it was', async () => {
      repo.findGroupsByIds.mockResolvedValue([group()]);

      await service.removeGroup(ORG, GROUP, req);

      expect(repo.softDeleteGroup).toHaveBeenCalledWith(ORG, GROUP);
      expect(drainAuditDrafts(req)).toEqual([
        expect.objectContaining({
          action: 'org.group.deleted',
          before: expect.objectContaining({ id: GROUP }),
          after: null,
        }),
      ]);
    });
  });

  describe('game access', () => {
    const entries = [
      { subjectType: 'group' as const, subjectId: GROUP, permissions: ALL },
      { subjectType: 'member' as const, subjectId: BOB, permissions: ALL },
    ];

    it('404s a game of another org before reading or writing anything', async () => {
      games.existsInOrg.mockResolvedValue(false);

      await expect(service.setGameAccess(ORG, GAME, { entries }, req)).rejects.toMatchObject({
        status: 404,
      });
      await expect(service.getGameAccess(ORG, GAME)).rejects.toMatchObject({ status: 404 });
      expect(repo.replaceGameAccess).not.toHaveBeenCalled();
      expect(repo.listGameAccess).not.toHaveBeenCalled();
    });

    it('refuses the same group or member twice', async () => {
      await expect(
        service.setGameAccess(ORG, GAME, { entries: [entries[1], entries[1]] }, req),
      ).rejects.toMatchObject({ status: 422 });
      expect(repo.replaceGameAccess).not.toHaveBeenCalled();
    });

    it('refuses a group the org does not have and an ineligible member', async () => {
      repo.findGroupsByIds.mockResolvedValue([]);
      await expect(service.setGameAccess(ORG, GAME, { entries }, req)).rejects.toMatchObject({
        status: 422,
      });

      repo.findGroupsByIds.mockResolvedValue([group()]);
      orgs.findMembersByIds.mockResolvedValue([member(BOB, { role: 'player' })]);
      await expect(service.setGameAccess(ORG, GAME, { entries }, req)).rejects.toMatchObject({
        status: 422,
        response: { fieldErrors: { entries: expect.any(String) } },
      });
      expect(repo.replaceGameAccess).not.toHaveBeenCalled();
    });

    it('replaces the access list with each permission flag, and audits the change', async () => {
      repo.findGroupsByIds.mockResolvedValue([group()]);

      await service.setGameAccess(ORG, GAME, { entries }, req);

      expect(repo.replaceGameAccess).toHaveBeenCalledWith(ORG, GAME, [
        {
          groupId: GROUP,
          userId: null,
          canManageAccess: true,
          canEditInfo: true,
          canManageTests: false,
          canViewReports: true,
        },
        {
          groupId: null,
          userId: BOB,
          canManageAccess: true,
          canEditInfo: true,
          canManageTests: false,
          canViewReports: true,
        },
      ]);
      expect(drainAuditDrafts(req)).toEqual([
        expect.objectContaining({ action: 'game.access.updated', entityId: GAME }),
      ]);
    });

    it('lists groups and members by name, leaving out those that no longer exist', async () => {
      const row = (over: Partial<GameAccessRow>) =>
        ({
          groupId: null,
          userId: null,
          canManageAccess: false,
          canEditInfo: true,
          canManageTests: false,
          canViewReports: false,
          ...over,
        }) as GameAccessRow;
      repo.listGameAccess.mockResolvedValue([
        row({ groupId: GROUP }),
        row({ userId: BOB }),
        row({ groupId: '01920000-0000-7000-8000-0000000000e9' }), // group deleted since
        row({ userId: ALICE }), // member left the org since
      ]);
      repo.findGroupsByIds.mockResolvedValue([group({ memberUserIds: [ALICE, BOB] })]);
      orgs.findMembersByIds.mockResolvedValue([member(BOB)]);

      const { data } = await service.getGameAccess(ORG, GAME);

      expect(data).toEqual([
        expect.objectContaining({
          subjectType: 'group',
          subjectId: GROUP,
          name: 'Arte',
          memberCount: 2,
          email: null,
        }),
        expect.objectContaining({
          subjectType: 'member',
          subjectId: BOB,
          name: 'Member c2',
          memberCount: null,
        }),
      ]);
      expect(data[0].permissions).toEqual({
        manageAccess: false,
        editInfo: true,
        manageTests: false,
        viewReports: false,
      });
    });
  });
});
