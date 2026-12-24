import { useQuery } from '@tanstack/react-query';
import { fetchDashboard, type DashboardStats } from '../api/dashboard.js';
import { fetchAdminMe } from '../api/me.js';

const CARDS: { key: keyof DashboardStats; label: string }[] = [
  { key: 'memberCount', label: '會員總數' },
  { key: 'pointsBalance', label: '抽獎點數總餘額' },
  { key: 'monthWinPoints', label: '本月中獎點數餘額' },
  { key: 'drawCount', label: '總抽獎次數' },
  { key: 'totalWinPoints', label: '累計送出中獎點數' },
  { key: 'totalPointsBurned', label: '累計扣除抽獎點數' },
];

export function Dashboard() {
  const me = useQuery({ queryKey: ['admin', 'me'], queryFn: fetchAdminMe });
  return (
    <section className="member-detail-page">
      <header className="member-detail-hero">
        <div>
          <p className="admin-eyebrow">Overview</p>
          <h1>儀表板</h1>
          <p>歡迎使用 Lucky Wheels Admin。請從導覽列進入各模組。</p>
        </div>
      </header>
      {me.data?.isMain && <Stats />}
    </section>
  );
}

function Stats() {
  const { data, isError } = useQuery({
    queryKey: ['admin', 'dashboard'],
    queryFn: fetchDashboard,
    refetchInterval: 60_000,
  });
  return (
    <>
      {isError && <p role="alert">統計讀取失敗，請重新整理頁面。</p>}
      <dl className="admin-dashboard-stats" aria-busy={!data && !isError}>
        {CARDS.map(({ key, label }) => (
          <div key={key}>
            <dt>{label}</dt>
            <dd>{data ? data[key].toLocaleString('zh-TW') : '—'}</dd>
          </div>
        ))}
      </dl>
      <p className="admin-dashboard-note">
        不含測試帳號與測試抽獎。中獎點數不含已取消的紀錄，本月以台灣時間計算。10 連抽算 10 次。
      </p>
    </>
  );
}
