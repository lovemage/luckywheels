import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { SCENE_HELPER_SOURCE } from './scene-helper.js';
import { CollectorError, type Credentials } from '../errors.js';
import { parseDetail, parseListItems, type ListRoom, type RawLabel, type RawListItem, type RoomDetail } from './parse.js';

// 一輪採集的瀏覽器流程：登入主站 → 轉點 0 進入 ATG → 開啟遊戲 → 選擇機台 → 讀列表與細項。
// 規則：不轉點（transfer_quota=0）、不下注、不按「確定」「鎖定」；只讀遊戲畫面上顯示的文字。

export const ATG_GAME_STORE = '54';

export interface AtgGame {
  code: string;
  name: string;
  /** 大廳卡片圖片的 alt（遊戲名稱）。不用圖片網址裡的資源 ID：ATG 每次改版（多在週二維護後）都會換 */
  lobbyAlt: RegExp;
  gameType: string;
}

export const GOLDEN_SETH: AtgGame = {
  code: 'golden-seth',
  name: '戰神賽特 II',
  // 目前是「戰神賽特2覺醒之力」；大廳另有一代「戰神賽特」，必須帶 2／II 才算
  lobbyAlt: /^\s*戰神賽特\s*(2|II|Ⅱ)/,
  gameType: 'slot-erase-any-times-2',
};

export const PAGE_COUNT = 9;

export { CollectorError, type Credentials };

export interface RoundOptions {
  headed?: boolean;
  /** 本輪要抓細項的機台號（依優先順序）；時間不夠時依序截斷 */
  detailTargets?: (rooms: ListRoom[]) => string[] | Promise<string[]>;
  /** 細項階段的時間上限（毫秒） */
  detailBudgetMs?: number;
  /** 整輪的時間上限（毫秒）。逾時直接關閉瀏覽器並拋出 ROUND_TIMEOUT，避免卡在沒有回應的頁面上 */
  roundTimeoutMs?: number;
  log?: (msg: string) => void;
}

export interface RoundResult {
  capturedAt: Date;
  rooms: ListRoom[];
  skippedListItems: RawListItem[];
  details: RoomDetail[];
  detailFailures: string[];
  /** 第一台細項面板的原始文字，用來核對節點名稱（例如前一／前二） */
  sampleDetailLabels: RawLabel[] | null;
  timings: { loginMs: number; enterGameMs: number; listMs: number; detailMs: number; detailAvgMs: number | null };
  pressMethods: Record<string, number>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 降低 CPU：容器沒有 GPU，Chromium 以軟體算繪 WebGL，遊戲預設 60fps 持續重繪是主要的 CPU 消耗。
// 採集只讀場景樹上的文字、用按鈕的 clickEvents 點擊，不需要高畫面更新率與大畫面。
// COLLECTOR_FRAME_RATE 可覆寫（0 = 不調整，維持遊戲預設）。
const VIEWPORT = { width: 960, height: 540 };
const DEFAULT_FRAME_RATE = 5;
function targetFrameRate(): number {
  const n = Number(process.env.COLLECTOR_FRAME_RATE);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_FRAME_RATE;
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs: number, intervalMs = 250): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(intervalMs);
  }
  return null;
}

export async function runRound(creds: Credentials, game: AtgGame, opts: RoundOptions = {}): Promise<RoundResult> {
  // COLLECTOR_BROWSER_CHANNEL=chrome：改用系統安裝的 Google Chrome（本機 OS 不支援 playwright install 時）
  const browser: Browser = await chromium.launch({
    headless: !opts.headed,
    channel: process.env.COLLECTOR_BROWSER_CHANNEL || undefined,
    // Playwright 預設收到 SIGTERM/SIGINT 就關閉瀏覽器，會讓部署時的「本輪結束後停止」失效（當下這一輪直接失敗）。
    // 關掉預設行為，由 index.ts 的訊號處理等本輪跑完；SIGKILL 時瀏覽器仍會隨容器一起結束。
    handleSIGTERM: false,
    handleSIGINT: false,
  });
  const round = runRoundIn(browser, creds, game, opts);
  if (!opts.roundTimeoutMs) return round;

  // 看門狗：page.evaluate 等呼叫本身沒有逾時，遊戲頁沒有回應時會一直等下去（2026-11-07 整個常駐程式因此停住 9 小時）。
  // 時間到就關掉瀏覽器（讓卡住的呼叫失敗），並且不再等這一輪，直接回報 ROUND_TIMEOUT。
  const limitMs = opts.roundTimeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      void browser.close().catch(() => {});
      reject(new CollectorError('ROUND_TIMEOUT', `本輪超過 ${Math.round(limitMs / 60_000)} 分鐘未完成，已中止`));
    }, limitMs);
  });
  round.catch(() => {}); // 逾時後這一輪的後續錯誤不再處理
  try {
    return await Promise.race([round, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function runRoundIn(browser: Browser, creds: Credentials, game: AtgGame, opts: RoundOptions): Promise<RoundResult> {
  const log = opts.log ?? (() => {});
  try {
    const context = await browser.newContext({ viewport: VIEWPORT, locale: 'zh-TW' });
    const t0 = Date.now();
    await login(context, creds);
    const loginMs = Date.now() - t0;
    log(`登入完成 ${loginMs}ms`);

    const t1 = Date.now();
    const page = await enterGame(context, creds, game);
    const enterGameMs = Date.now() - t1;
    log(`已進入選擇機台 ${enterGameMs}ms`);

    const pressMethods: Record<string, number> = {};
    const press = async (expr: string) => {
      const res = (await page.evaluate(expr)) as { method: string | null; point: { x: number; y: number; inside: boolean } | null } | null;
      if (!res) return false;
      if (res.method) {
        pressMethods[res.method] = (pressMethods[res.method] ?? 0) + 1;
      } else if (res.point?.inside) {
        await page.mouse.click(res.point.x, res.point.y);
        pressMethods.mouse = (pressMethods.mouse ?? 0) + 1;
      } else {
        return false;
      }
      return true;
    };

    // 切到第 p 頁：讀到的機台號全落在該頁範圍、且連續兩次讀取台數相同才算完成；
    // 偶爾切頁請求沒有回應（讀到 0 台），5 秒沒資料就重按，最多 3 次。
    const openPage = async (p: number): Promise<RawListItem[]> => {
      const lo = (p - 1) * 500 + 1;
      const hi = p * 500;
      let lastCount = -1;
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (!(await press(`window.__lw.pressPage(${p})`))) throw new CollectorError('ROOM_LIST_FAILED', `找不到分頁 ${p}`);
        const items = await waitFor(async () => {
          const list = (await page.evaluate('window.__lw.readList()')) as RawListItem[];
          const inRange = list.length > 0 && list.every((i) => i.roomNo && Number(i.roomNo) >= lo && Number(i.roomNo) <= hi);
          const stable = inRange && list.length === lastCount;
          lastCount = inRange ? list.length : -1;
          return stable ? list : null;
        }, 5_000);
        if (items) return items;
        log(`分頁 ${p} 第 ${attempt} 次沒有回應，重試`);
      }
      await saveDebug(page, `page-${p}-timeout`);
      throw new CollectorError('ROOM_LIST_FAILED', `分頁 ${p} 讀取逾時`);
    };

    // 列表層：逐頁切換
    const t2 = Date.now();
    const rawItems: RawListItem[] = [];
    for (let p = 1; p <= PAGE_COUNT; p++) {
      const items = await openPage(p);
      rawItems.push(...items);
      log(`分頁 ${p}：${items.length} 台`);
    }
    const capturedAt = new Date();
    const { rooms, skipped } = parseListItems(rawItems);
    const listMs = Date.now() - t2;

    // 細項層：選取機台（不按確定），等面板機台號換成目標後讀取
    const t3 = Date.now();
    const targets = (await opts.detailTargets?.(rooms)) ?? [];
    const details: RoomDetail[] = [];
    const detailFailures: string[] = [];
    let sampleDetailLabels: RawLabel[] | null = null;
    let currentPage = PAGE_COUNT;
    const overBudget = () => !!opts.detailBudgetMs && Date.now() - t3 > opts.detailBudgetMs;
    // 遊戲偶爾整頁不回應切頁（Railway 上每天數次）。細項階段遇到時只跳過該頁，列表與已抓到的細項照常寫入，
    // 不讓整輪失敗；連續兩頁都切不過去就提早結束細項階段。
    const failedPages = new Set<number>();
    const MAX_FAILED_PAGES = 2;
    const readRoom = async (roomNo: string): Promise<RoomDetail | null> => {
      const page_ = Math.floor((Number(roomNo) - 1) / 500) + 1;
      if (failedPages.has(page_) || failedPages.size >= MAX_FAILED_PAGES) return null;
      if (page_ !== currentPage) {
        try {
          await openPage(page_);
        } catch (err) {
          if (!(err instanceof CollectorError) || err.code !== 'ROOM_LIST_FAILED') throw err;
          failedPages.add(page_);
          currentPage = -1; // 不確定停在哪一頁，下一台一律重新切頁
          log(`細項階段切到分頁 ${page_} 失敗，略過該頁剩下的機台`);
          return null;
        }
        currentPage = page_;
      }
      // 低畫面更新率下，遊戲偶爾會吃掉點擊（面板停在上一台），4 秒沒換到目標就重按一次，總共最多等 8 秒
      let labels: RawLabel[] | null = null;
      for (let attempt = 0; attempt < 2 && !labels; attempt++) {
        if (!(await press(`window.__lw.pressRoom(${JSON.stringify(roomNo)})`))) return null;
        labels = await waitFor(async () => {
          const l = (await page.evaluate('window.__lw.readDetail()')) as RawLabel[] | null;
          return l && parseDetail(l)?.roomNo === roomNo ? l : null;
        }, 4_000, 150);
      }
      const detail = labels && parseDetail(labels);
      if (detail) sampleDetailLabels ??= labels;
      return detail;
    };
    const failed: string[] = [];
    for (const roomNo of targets) {
      if (overBudget()) break;
      const detail = await readRoom(roomNo);
      if (detail) details.push(detail);
      else failed.push(roomNo);
    }
    // 失敗的機台（多半是剛切頁、列表重繪時點到舊節點）在時間預算內再試一次
    for (const roomNo of failed) {
      const detail = overBudget() ? null : await readRoom(roomNo);
      if (detail) details.push(detail);
      else detailFailures.push(roomNo);
    }
    if (failedPages.size >= MAX_FAILED_PAGES) log(`細項階段有 ${failedPages.size} 頁切換失敗，提早結束細項`);
    const detailMs = Date.now() - t3;

    return {
      capturedAt,
      rooms,
      skippedListItems: skipped,
      details,
      detailFailures,
      sampleDetailLabels,
      timings: {
        loginMs,
        enterGameMs,
        listMs,
        detailMs,
        detailAvgMs: details.length ? Math.round(detailMs / details.length) : null,
      },
      pressMethods,
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

async function login(context: BrowserContext, creds: Credentials) {
  const origin = new URL(creds.casinoUrl).origin;
  const res = await context.request.post(`${origin}/mobile/op/sty1_home_op.php?pdisplay=login`, {
    form: { userid: creds.account, passwd: creds.password, lang: 'tw' },
    headers: { 'X-Requested-With': 'XMLHttpRequest', Referer: `${origin}/mobile/sty4_home.php` },
  });
  const body = await res.text();
  // 成功時回 location.reload()；失敗時是錯誤訊息彈窗（不把回應內容寫進 log，避免夾帶帳號資訊）
  // 娛樂城要求定期更換密碼時，登入回應會導向改密碼頁
  if (res.ok() && body.includes('update_cus_pass')) {
    throw new CollectorError('LOGIN_FAILED', '娛樂城要求採集帳號更改密碼：請登入娛樂城改密碼，再到後台更新採集帳號密碼');
  }
  if (!res.ok() || !body.includes('location.reload')) {
    throw new CollectorError('LOGIN_FAILED', `登入失敗（HTTP ${res.status()}）`);
  }
}

async function enterGame(context: BrowserContext, creds: Credentials, game: AtgGame): Promise<Page> {
  const origin = new URL(creds.casinoUrl).origin;
  const page = await context.newPage();
  // 轉點頁會自動以 transfer_quota=0 呼叫「進入遊戲」，再導向 ATG 大廳（同分頁或新分頁）
  const lobbyPage = await Promise.race([
    page.waitForURL(/godeebxp\.com/, { timeout: 30_000 }).then(() => page),
    context.waitForEvent('page', { timeout: 30_000 }).then(async (p) => {
      await p.waitForURL(/godeebxp\.com/, { timeout: 30_000 });
      return p;
    }),
    page.goto(`${origin}/mobile/check_games.php?game_store=${ATG_GAME_STORE}&type=0&transfer_quota=`).then(() => new Promise<never>(() => {})),
  ]).catch(() => null);
  if (!lobbyPage) throw new CollectorError('ENTER_GAME_FAILED', '未導向 ATG 大廳');

  // 大廳（Vue 頁面）：依卡片圖片的 alt（遊戲名稱）找到該遊戲，按它的「開始遊戲」。
  // 遊戲用的 token 由大廳發出，大廳網址上的 t= 不能直接開遊戲（會出現「找不到 Token 資料」）。
  const startButton = lobbyPage
    .locator('.card', { has: lobbyPage.getByAltText(game.lobbyAlt) })
    .locator('button', { hasText: '開始遊戲' });
  try {
    await startButton.first().waitFor({ state: 'attached', timeout: 30_000 });
  } catch {
    await saveDebug(lobbyPage, 'lobby-card-missing');
    throw new CollectorError('ENTER_GAME_FAILED', `大廳找不到遊戲 ${game.name}`);
  }
  const gamePage = await Promise.race([
    lobbyPage.waitForURL(/\/egames\/[0-9a-f]{40}\/game\//, { timeout: 30_000 }).then(() => lobbyPage),
    context.waitForEvent('page', { timeout: 30_000 }).then(async (p) => {
      await p.waitForURL(/\/egames\/[0-9a-f]{40}\/game\//, { timeout: 30_000 });
      return p;
    }),
    startButton.first().click({ force: true }).then(() => new Promise<never>(() => {})),
  ]).catch(() => null);
  if (!gamePage) {
    await saveDebug(lobbyPage, 'game-not-opened');
    throw new CollectorError('ENTER_GAME_FAILED', `無法開啟遊戲 ${game.name}`);
  }
  // 網址的 gn 是固定的遊戲代碼，用來確認沒有開到別款遊戲（避免把別款的機台寫進 DB）
  if (new URL(gamePage.url()).searchParams.get('gn') !== game.code) {
    throw new CollectorError('ENTER_GAME_FAILED', `開啟的遊戲不是 ${game.name}`);
  }

  const ready = await waitFor(async () => {
    await gamePage.evaluate(SCENE_HELPER_SOURCE);
    return (await gamePage.evaluate('window.__lw.ready()')) as boolean;
  }, 60_000, 1000);
  if (!ready) throw new CollectorError('SCENE_NOT_READY', '遊戲場景未載入');

  // 開始畫面 →「開始遊戲」→ 跳出選擇機台
  const opened = await waitFor(async () => {
    const list = (await gamePage.evaluate('window.__lw.readList()')) as RawListItem[];
    if (list.length > 0) return true;
    const res = (await gamePage.evaluate('window.__lw.pressText("開始遊戲")')) as { method: string | null; point: { x: number; y: number; inside: boolean } | null } | null;
    if (res && !res.method && res.point?.inside) await gamePage.mouse.click(res.point.x, res.point.y);
    return false;
  }, 60_000, 2000);
  if (!opened) {
    await saveDebug(gamePage, 'select-room-missing');
    throw new CollectorError('SCENE_NOT_READY', '選擇機台未出現');
  }
  // 進到選擇機台後才降畫面更新率（開始畫面的動畫在低 fps 下可能出不來）
  const fps = targetFrameRate();
  if (fps > 0) await gamePage.evaluate(`window.cc.game.frameRate = ${fps}`).catch(() => {});
  return gamePage;
}

// COLLECTOR_DEBUG_DIR 有設定時，失敗當下存截圖與場景文字節點（不含 token：網址不寫入）
async function saveDebug(page: Page, name: string) {
  const dir = process.env.COLLECTOR_DEBUG_DIR;
  if (!dir) return;
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: `${dir}/${name}.png` }).catch(() => {});
  const labels = await page.evaluate('window.__lw && window.__lw.debug()').catch((e) => String(e));
  writeFileSync(`${dir}/${name}.json`, JSON.stringify(labels, null, 2));
}
