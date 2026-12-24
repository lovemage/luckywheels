import { Hono } from 'hono';
import { prisma } from '../../db.js';
import { requireAdmin, requireMainAdmin } from '../auth/middleware.js';

export const adminDashboardRoutes = new Hono();

// 台灣沒有日光節約時間，固定 UTC+8
const TAIPEI_OFFSET = 8 * 60 * 60 * 1000;

/** 台北時間本月 1 日 00:00 對應的 UTC 時間 */
export function taipeiMonthStart(now: Date): Date {
  const tp = new Date(now.getTime() + TAIPEI_OFFSET);
  return new Date(Date.UTC(tp.getUTCFullYear(), tp.getUTCMonth(), 1) - TAIPEI_OFFSET);
}

// 全站營運數字，只開放主帳號。測試帳號與測試抽獎一律不計；中獎點數不含已取消的紀錄。
adminDashboardRoutes.get('/api/admin/dashboard', requireAdmin, requireMainAdmin, async (c) => {
  const realUser = { accountType: { not: 'test' as const } };
  const validWin = { isTest: false, status: { not: 'cancelled' as const } };
  const [members, points, burned, drawCount, wonTotal, wonMonth] = await Promise.all([
    prisma.user.count({ where: realUser }),
    prisma.user.aggregate({ where: realUser, _sum: { points: true } }),
    // 只有正式抽獎會累加 totalBurnAmount，因此不用再排除帳號類型
    prisma.user.aggregate({ _sum: { totalBurnAmount: true } }),
    // 每次轉動一筆，10 連抽算 10 次
    prisma.drawLog.count({ where: { isTest: false } }),
    prisma.redemption.aggregate({ where: validWin, _sum: { totalWinAmount: true } }),
    prisma.redemption.aggregate({
      where: { ...validWin, createdAt: { gte: taipeiMonthStart(new Date()) } },
      _sum: { totalWinAmount: true },
    }),
  ]);
  return c.json({
    memberCount: members,
    pointsBalance: points._sum.points ?? 0,
    monthWinPoints: wonMonth._sum.totalWinAmount ?? 0,
    drawCount,
    totalWinPoints: wonTotal._sum.totalWinAmount ?? 0,
    totalPointsBurned: burned._sum.totalBurnAmount ?? 0,
  });
});
