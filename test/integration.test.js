// 整合測試：真的 PostgreSQL + 真的 Express app（不打 Yahoo、不寄信）
// 執行：TEST_DATABASE_URL=postgresql://.../portfolio_test npx prisma migrate deploy && npm test
// 只認 TEST_DATABASE_URL，不讀 DATABASE_URL：避免一不小心對開發或正式資料庫寫入測試資料
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DB = process.env.TEST_DATABASE_URL;
const skip = TEST_DB ? false : '未設定 TEST_DATABASE_URL';

let prisma, server, base, checkWatchlistAlerts;
const DEMO = 'demo-user';
const UIDS = [DEMO, 'it-alice', 'it-bob'];

before(async () => {
  if (skip) return;
  // 必須在 import 任何會建立 PrismaClient 的模組之前換掉連線字串
  process.env.DATABASE_URL = TEST_DB;
  prisma = (await import('../utils/prisma.js')).default;
  ({ checkWatchlistAlerts } = await import('../services/watchlistAlertService.js'));
  const app = (await import('../app.js')).default;

  await prisma.users.deleteMany({ where: { uid: { in: UIDS } } }); // 上次中斷留下的資料
  await prisma.users.createMany({
    data: UIDS.map(uid => ({ uid, email: `${uid}@example.com` })),
  });

  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  server?.close();
  await prisma.users.deleteMany({ where: { uid: { in: UIDS } } }); // onDelete: Cascade 會帶走其他資料
  await prisma.$disconnect();
});

test('GET /api/portfolio：未登入讀 demo 帳號資料，偏移容忍值轉成百分比', { skip }, async () => {
  await prisma.portfolios.create({ data: { uid: DEMO, name: 'Demo 組合', drift_threshold: 0.05 } });

  const res = await fetch(`${base}/api/portfolio?uid=it-alice`); // 帶別人的 uid 也會被覆寫成 demo-user
  assert.equal(res.status, 200);
  const { portfolios } = await res.json();
  assert.deepEqual(portfolios.map(p => [p.name, p.drift_threshold]), [['Demo 組合', 5]]);
});

test('寫入 API：未登入 403、假 token 401，資料庫不變', { skip }, async () => {
  const post = headers => fetch(`${base}/api/portfolio`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ name: '不該建立' }),
  });

  assert.equal((await post({})).status, 403);
  assert.equal((await post({ Authorization: 'Bearer not-a-real-token' })).status, 401);
  assert.equal(await prisma.portfolios.count({ where: { name: '不該建立' } }), 0);
});

test('到價通知：寄成功才寫入 alerted_at，寄失敗隔天重試，已通知的不重寄', { skip }, async () => {
  await prisma.watchlist.createMany({
    data: [
      { uid: 'it-alice', symbol: 'AAPL', target_price: 200, alert_above: true },  // 現價 210 → 到價
      { uid: 'it-alice', symbol: 'NVDA', target_price: 500, alert_above: true },  // 現價 400 → 未到
      { uid: 'it-bob', symbol: 'TSLA', target_price: 150, alert_above: false },   // 現價 140 → 到價，但寄信失敗
    ],
  });
  const prices = { AAPL: 210, NVDA: 400, TSLA: 140 };
  const sentTo = [];
  const run = () => checkWatchlistAlerts({
    getPrice: async s => prices[s] ?? null,
    send: async to => { sentTo.push(to); return to !== 'it-bob@example.com'; },
  });
  const alerted = async () => Object.fromEntries(
    (await prisma.watchlist.findMany({ where: { uid: { in: ['it-alice', 'it-bob'] } } }))
      .map(r => [r.symbol, r.alerted_at !== null])
  );

  await run();
  assert.deepEqual(sentTo.sort(), ['it-alice@example.com', 'it-bob@example.com']);
  assert.deepEqual(await alerted(), { AAPL: true, NVDA: false, TSLA: false });

  sentTo.length = 0;
  await run(); // 隔天：alice 已通知過不再寄，bob 上次失敗要重寄
  assert.deepEqual(sentTo, ['it-bob@example.com']);
});
