// server.js：正式啟動入口（listen + 每日排程）；路由與中介層在 app.js
import app from './app.js';
import task from './jobs/dailyPortfolioCheck.js'; // 每日投資組合偏差檢查服務

task.start(); // 啟動每日任務

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`
      🚀 =============== ============== =============== 🚀
      🚀 =============== Server running =============== 🚀
      🚀 =============== ============== =============== 🚀
    `);
});
