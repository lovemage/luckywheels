import { api } from './client.js';

export interface DashboardStats {
  memberCount: number;
  pointsBalance: number;
  monthWinPoints: number;
  drawCount: number;
  totalWinPoints: number;
  totalPointsBurned: number;
}

export function fetchDashboard(): Promise<DashboardStats> {
  return api('/api/admin/dashboard');
}
