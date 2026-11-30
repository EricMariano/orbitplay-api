import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditRecord } from '../../shared/audit/audit-recorder';
import type { AuditRepository } from './audit.repository';
import { AuditService } from './audit.service';

const ORG = '01920000-0000-7000-8000-0000000000a1';
const USER = '01920000-0000-7000-8000-0000000000c1';
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('AuditService', () => {
  let repo: Record<'insertMany' | 'countForEntity' | 'listForOrg', ReturnType<typeof vi.fn>>;
  let service: AuditService;

  beforeEach(() => {
    repo = {
      insertMany: vi.fn().mockResolvedValue(undefined),
      countForEntity: vi.fn().mockResolvedValue(3),
      listForOrg: vi.fn(),
    };
    service = new AuditService(repo as unknown as AuditRepository);
  });

  it('stores every record of a request in one write, each with its own id', async () => {
    const full: AuditRecord = {
      organizationId: ORG,
      actorUserId: USER,
      action: 'game.updated',
      entity: 'games',
      entityId: 'g1',
      before: { title: 'A' },
      after: { title: 'B' },
      ip: '203.0.113.9',
      requestId: 'req-1',
    };
    // Optional parts left out: they are stored as null, never as undefined.
    const bare = {
      ...full,
      entityId: undefined,
      before: undefined,
      after: undefined,
    } as unknown as AuditRecord;

    await service.record([full, bare]);

    expect(repo.insertMany).toHaveBeenCalledTimes(1);
    const [rows] = repo.insertMany.mock.calls[0] as [Record<string, unknown>[]];
    expect(rows[0]).toEqual({ id: expect.stringMatching(UUID_V7), ...full });
    expect(rows[1]).toMatchObject({
      entityId: null,
      before: null,
      after: null,
      ip: '203.0.113.9',
      requestId: 'req-1',
    });
    expect(rows[0].id).not.toBe(rows[1].id);
  });

  it('lists an org page with ISO dates and the actor e-mail, keeping the cursor', async () => {
    repo.listForOrg.mockResolvedValue({
      data: [
        {
          id: 'a1',
          actorUserId: USER,
          actorEmail: 'owner@orbitplay.dev',
          action: 'game.updated',
          entity: 'games',
          entityId: 'g1',
          before: null,
          after: { title: 'B' },
          createdAt: new Date('2026-11-30T12:00:00.000Z'),
        },
      ],
      nextCursor: 'next',
    });

    const page = await service.listForOrg(ORG, { limit: 20 } as never);

    expect(repo.listForOrg).toHaveBeenCalledWith(ORG, { limit: 20 });
    expect(page).toEqual({
      data: [
        {
          id: 'a1',
          actorUserId: USER,
          actorEmail: 'owner@orbitplay.dev',
          action: 'game.updated',
          entity: 'games',
          entityId: 'g1',
          before: null,
          after: { title: 'B' },
          createdAt: '2026-11-30T12:00:00.000Z',
        },
      ],
      nextCursor: 'next',
    });
  });

  it('counts the records of one entity', async () => {
    await expect(service.countForEntity('games', 'g1')).resolves.toBe(3);
    expect(repo.countForEntity).toHaveBeenCalledWith('games', 'g1');
  });
});
