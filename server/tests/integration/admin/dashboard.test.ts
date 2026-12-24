import { describe, it, expect, beforeEach } from 'vitest';
import { app } from '../../../src/index.js';
import { prisma } from '../../../src/db.js';
import { taipeiMonthStart } from '../../../src/admin/routes/dashboard.js';
import { resetDb } from '../../helpers/db.js';
import { createAdmin, adminHeaders } from '../../helpers/admin.js';
import { createUser, createPrize, createRedemption, createDrawLog } from '../../helpers/factories.js';

const get = async (admin: { id: string; email: string }) =>
  app.request('/api/admin/dashboard', { headers: await adminHeaders(admin.id, admin.email) });

describe('GET /api/admin/dashboard', () => {
  beforeEach(resetDb);

  it('沒有資料時全部為 0', async () => {
    const r = await get(await createAdmin());
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      memberCount: 0, pointsBalance: 0, monthWinPoints: 0, drawCount: 0, totalWinPoints: 0, totalPointsBurned: 0,
    });
  });

  it('排除測試資料與已取消中獎，本月以台北時間切分', async () => {
    const u = await createUser({ points: 100, totalBurnAmount: 54 });
    await createUser({ points: 20, accountType: 'pending' });
    const t = await createUser({ points: 9999, accountType: 'test' });
    const prize = await createPrize();
    const monthStart = taipeiMonthStart(new Date());

    const now = await createRedemption({ userId: u.id, totalWinAmount: 300, tier: 'multi' });
    for (let i = 0; i < 10; i++) await createDrawLog({ userId: u.id, redemptionId: now.id, prizeId: prize.id, subIndex: i, tier: 'multi' });
    const first = await createRedemption({ userId: u.id, totalWinAmount: 40, status: 'delivered' });
    await prisma.redemption.update({ where: { id: first.id }, data: { createdAt: monthStart } });
    const last = await createRedemption({ userId: u.id, totalWinAmount: 5 });
    await prisma.redemption.update({ where: { id: last.id }, data: { createdAt: new Date(monthStart.getTime() - 1) } });
    await createRedemption({ userId: u.id, totalWinAmount: 1000, status: 'cancelled' });
    const test = await createRedemption({ userId: t.id, totalWinAmount: 5000, isTest: true });
    const log = await createDrawLog({ userId: t.id, redemptionId: test.id, prizeId: prize.id });
    await prisma.drawLog.update({ where: { id: log.id }, data: { isTest: true } });

    expect(await (await get(await createAdmin())).json()).toEqual({
      memberCount: 2, pointsBalance: 120, monthWinPoints: 340, drawCount: 10, totalWinPoints: 345, totalPointsBurned: 54,
    });
  });

  it('未登入 401，子帳號 403', async () => {
    expect((await app.request('/api/admin/dashboard')).status).toBe(401);
    const sub = await createAdmin();
    await prisma.adminUser.update({ where: { id: sub.id }, data: { isMain: false, allowedNavs: ['users', 'redemptions'] } });
    expect((await get(sub)).status).toBe(403);
  });

  it('台北時間月初換算', () => {
    expect(taipeiMonthStart(new Date('2026-12-31T15:59:59Z')).toISOString()).toBe('2026-11-30T16:00:00.000Z');
    expect(taipeiMonthStart(new Date('2026-12-31T16:00:00Z')).toISOString()).toBe('2026-12-31T16:00:00.000Z');
  });
});
