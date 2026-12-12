import express from 'express';
import fetch from 'node-fetch';
import YahooFinance from 'yahoo-finance2';
import { buildSymbolCandidates, normalizeSymbol } from '../utils/symbol.js';
const yahooFinance = new YahooFinance();

const router = express.Router();

import prisma from '../utils/prisma.js';
import { SUPPORTED_CURRENCIES, convert, fxSymbolOf, ratesForDates, ratesOnDate } from '../services/fx.js';

const RECOMMENDATION_CARD_DEFAULT_LIMIT = 5;
const RECOMMENDATION_CARD_MAX_LIMIT = 10;

const toFiniteNumber = (value) => {
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? numberValue : null;
};

// 取最後一個交易時段的收盤價：交易時段不超過 20 小時，前一時段收盤距今必定更遠
export const lastSessionCloses = (quotes = []) => {
  const valid = (quotes || []).filter(q => Number.isFinite(q?.close) && q?.date);
  if (!valid.length) return [];
  const lastTime = new Date(valid[valid.length - 1].date).getTime();
  return valid
    .filter(q => new Date(q.date).getTime() >= lastTime - 20 * 3600000)
    .map(q => Number(q.close.toFixed(4)));
};

// 迷你走勢圖用：最後一個交易時段的 5 分 K 收盤價；抓不到就回空陣列，不讓整張卡片失敗
// ponytail: 每檔各打一次 chart；卡片上限 10 檔，量大再改用 Yahoo spark 批次端點
const fetchSessionCloses = async (symbol) => {
  try {
    const chart = await yahooFinance.chart(symbol, {
      period1: new Date(Date.now() - 4 * 86400000),
      interval: '5m',
      includePrePost: false,
    }, { validateResult: false });
    return lastSessionCloses(chart?.quotes);
  } catch {
    return [];
  }
};

const parseRecommendationLimit = (value) => {
  const parsed = Number.parseInt(String(value ?? RECOMMENDATION_CARD_DEFAULT_LIMIT), 10);
  if (!Number.isFinite(parsed)) return RECOMMENDATION_CARD_DEFAULT_LIMIT;
  return Math.min(Math.max(parsed, 1), RECOMMENDATION_CARD_MAX_LIMIT);
};

const toDateOnly = (date) => {
  return date.toISOString().split('T')[0];
};

const normalizeCloseQuotes = (quotes = []) => {
  return quotes
    .map((item) => ({
      close: toFiniteNumber(item?.close),
      date: item?.date ? new Date(item.date) : null,
    }))
    .filter((item) => item.close !== null && item.date && !Number.isNaN(item.date.getTime()))
    .sort((a, b) => a.date - b.date);
};

const calculateDailyChangeFromQuotes = (quotes = []) => {
  const normalized = normalizeCloseQuotes(quotes);
  if (normalized.length < 2) {
    return {
      regularMarketChange: null,
      regularMarketChangePercent: null,
      regularMarketPrice: normalized.length ? normalized[normalized.length - 1].close : null,
    };
  }

  const previousClose = normalized[normalized.length - 2].close;
  const latestClose = normalized[normalized.length - 1].close;
  const change = latestClose - previousClose;
  const changePercent = previousClose !== 0 ? (change / previousClose) * 100 : null;

  return {
    regularMarketChange: Number(change.toFixed(2)),
    regularMarketChangePercent: changePercent === null ? null : Number(changePercent.toFixed(2)),
    regularMarketPrice: Number(latestClose.toFixed(2)),
  };
};

const hasQuoteChangeFields = (quoteData) => {
  return toFiniteNumber(quoteData?.regularMarketChange) !== null
    && toFiniteNumber(quoteData?.regularMarketChangePercent) !== null;
};

const fetchQuoteForRecommendation = async (symbol) => {
  try {
    const quoteCombineData = await yahooFinance.quoteCombine(symbol, undefined, {
      validateResult: false,
    });
    if (quoteCombineData && typeof quoteCombineData === 'object') {
      return { quoteData: quoteCombineData, source: 'quoteCombine' };
    }
  } catch (error) {
    console.warn(`[recommend/cards] quoteCombine failed for ${symbol}:`, error?.message || error);
  }

  try {
    const quoteData = await yahooFinance.quote(symbol);
    if (quoteData && typeof quoteData === 'object') {
      return { quoteData, source: 'quote' };
    }
  } catch (error) {
    console.warn(`[recommend/cards] quote failed for ${symbol}:`, error?.message || error);
  }

  return { quoteData: null, source: 'none' };
};

const buildRecommendationCard = async ({ symbol, score }) => {
  const { quoteData, source: quoteSource } = await fetchQuoteForRecommendation(symbol);

  let regularMarketPrice = toFiniteNumber(quoteData?.regularMarketPrice);
  let regularMarketChange = toFiniteNumber(quoteData?.regularMarketChange);
  let regularMarketChangePercent = toFiniteNumber(quoteData?.regularMarketChangePercent);
  let growthSource = hasQuoteChangeFields(quoteData) ? quoteSource : 'none';

  if (regularMarketChange === null || regularMarketChangePercent === null || regularMarketPrice === null) {
    const period2 = toDateOnly(new Date());
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - 10);
    const period1 = toDateOnly(startDate);

    try {
      const chartData = await yahooFinance.chart(symbol, {
        period1,
        period2,
        interval: '1d',
      });
      const fallback = calculateDailyChangeFromQuotes(chartData?.quotes || []);

      if (regularMarketPrice === null && fallback.regularMarketPrice !== null) {
        regularMarketPrice = fallback.regularMarketPrice;
      }
      if (regularMarketChange === null && fallback.regularMarketChange !== null) {
        regularMarketChange = fallback.regularMarketChange;
      }
      if (regularMarketChangePercent === null && fallback.regularMarketChangePercent !== null) {
        regularMarketChangePercent = fallback.regularMarketChangePercent;
      }
      if (fallback.regularMarketChange !== null && fallback.regularMarketChangePercent !== null) {
        growthSource = 'chart';
      }
    } catch (error) {
      console.warn(`[recommend/cards] chart fallback failed for ${symbol}:`, error?.message || error);
    }
  }

  return {
    symbol,
    score: Number(Number(score).toFixed(6)),
    longName: quoteData?.longName || '',
    shortName: quoteData?.shortName || '',
    name: quoteData?.longName || quoteData?.shortName || symbol,
    quoteType: quoteData?.quoteType || '',
    regularMarketPrice,
    regularMarketChange,
    regularMarketChangePercent,
    currency: quoteData?.currency || '',
    fullExchangeName: quoteData?.fullExchangeName || '',
    growthSource,
    hasPartialData: regularMarketPrice === null
      || regularMarketChange === null
      || regularMarketChangePercent === null,
  };
};

/**
 * 回測：同樣的每日淨投入改買基準。flow > 0 以當日價格買進、< 0 賣出（最多賣光，不放空），回傳每日市值。
 * flows、prices 逐日對齊，都已換成同一幣別；當日沒價格回 null。
 */
export const benchmarkValues = (flows, prices) => {
  let units = 0;
  return flows.map((flow, i) => {
    const px = prices[i];
    if (!(px > 0)) return null;
    units = Math.max(0, units + flow / px);
    return units * px;
  });
};

// 搜尋股票代碼（模糊查詢）
router.get('/symbol', async (req, res) => {
    const { query } = req.query;
    console.log('Received /api/yahooFinance/symbol request:', query);
  try {
    // Yahoo Search schema 偶爾漂移，這裡以無驗證模式抓原始結果避免整包失敗。
    const result = await yahooFinance.search(query, undefined, { validateResult: false });
    const validQuotes = result.quotes.filter(q => q.isYahooFinance && q.symbol);
    res.json(validQuotes);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 即時報價
router.get('/quote', async (req, res) => {
    const { symbol } = req.query;
    console.log('Received /api/yahooFinance/quote request:', req.query);
  try {
    const result = await yahooFinance.quote(symbol);
    // spark=1：每檔附上最後一個交易時段的 5 分 K 收盤價（儀表板大盤指數迷你走勢圖）
    if (req.query.spark) {
      const list = [].concat(result ?? []);
      await Promise.all(list.map(async (q) => { q.spark = await fetchSessionCloses(q.symbol); }));
    }
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 歷史股價（chart）
router.get('/chart', async (req, res) => {
    const { symbol, period1, period2, interval = '1d' } = req.query;
    console.log('Received /api/yahooFinance/chart request:', req.query);
  try {
    const result = await yahooFinance.chart(symbol, { period1, period2, interval });
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 拿 user holdings 的歷史股價（依交易紀錄計算持股價值）for Dashboard 每日總資產成長曲線 Chart
router.get('/holdings-chart', async (req, res) => {
  const { uid, portfolio_id, interval = '1d' } = req.query;
  let { period1, period2 } = req.query;
  // 回傳的市值換成這個幣別（逐日用當天的歷史匯率）
  const currency = String(req.query.currency || 'USD').toUpperCase();

  try {
    if (!uid || !portfolio_id) {
      return res.status(400).json({ message: 'Missing required fields: uid, portfolio_id' });
    }
    if (!['1d', '1wk', '1mo'].includes(interval)) {
      return res.status(400).json({ message: 'interval must be one of 1d | 1wk | 1mo' });
    }
    if (!SUPPORTED_CURRENCIES.includes(currency)) {
      return res.status(400).json({ message: `currency must be one of ${SUPPORTED_CURRENCIES.join(' | ')}` });
    }

    // 可選：只算部分標的（逗號分隔），給儀表板的持股篩選用；不給就是整個 portfolio
    const onlySymbols = req.query.symbols
      ? new Set(String(req.query.symbols).split(',').map((s) => normalizeSymbol(s.trim())).filter(Boolean))
      : null;
    if (onlySymbols && onlySymbols.size > 100) {
      return res.status(400).json({ message: 'symbols accepts at most 100 entries' });
    }

    // 可選：回測基準（例如 VT、0050），每點多一個 benchmark：同樣的資金進出改買它的市值
    const benchmark = req.query.benchmark ? normalizeSymbol(req.query.benchmark) : null;
    if (benchmark && !/^[A-Z0-9^][A-Z0-9.^=-]{0,14}$/.test(benchmark)) {
      return res.status(400).json({ message: 'invalid benchmark symbol' });
    }

    // 1) 抓此 portfolio 的所有交易（依日期排序），有指定 symbols 時只留那些
    const txs = (await prisma.transactions.findMany({
      where: { uid, portfolio_id: Number(portfolio_id) },
      orderBy: { transaction_date: 'asc' }
    })).filter((tx) => !onlySymbols || onlySymbols.has(normalizeSymbol(tx.symbol)));

    if (!txs || txs.length === 0) {
      return res.status(404).json({ message: 'No transactions found' });
    }

    // 2) 期間處理：若沒給 period1/period2，預設用最早交易日 ~ 今天
    const earliestTxDate = new Date(txs[0].transaction_date);
    const defaultStart = new Date(Date.UTC(
      earliestTxDate.getUTCFullYear(),
      earliestTxDate.getUTCMonth(),
      earliestTxDate.getUTCDate()
    ));
    const defaultEnd = new Date(); // now

    const parseDateParam = (v, fallback) => {
      if (!v) return fallback;
      // 支援：毫秒/秒 timestamp、'YYYY-MM-DD'、ISO 字串
      if (typeof v === 'string' && /^\d+$/.test(v)) {
        const num = Number(v);
        // 粗略判斷長度：10位(秒) -> *1000，13位(毫秒) -> 直接用
        return new Date(num < 1e12 ? num * 1000 : num);
      }
      const d = new Date(v);
      return isNaN(d) ? fallback : d;
    };

    const startDate = parseDateParam(period1, defaultStart);
    const endDate = parseDateParam(period2, defaultEnd);
    if (startDate > endDate) {
      return res.status(400).json({ message: 'period1 must be <= period2' });
    }

    // 3) 交易分組（按 symbol），同時規範 type 為 buy/sell
    const txBySymbol = {};
    const currencyBySymbol = {}; // 與 holdingCalc 相同：取該 symbol 第一筆交易的幣別
    for (const tx of txs) {
      const symbol = normalizeSymbol(tx.symbol);
      const type = String(tx.transaction_type || '').toLowerCase();
      currencyBySymbol[symbol] ??= String(tx.currency || 'USD').toUpperCase();
      if (!txBySymbol[symbol]) txBySymbol[symbol] = [];
      txBySymbol[symbol].push({
        date: new Date(tx.transaction_date),
        shares: Number(tx.shares),
        price: Number(tx.price),
        fee: Number(tx.fee ?? 0),
        type
      });
    }
    // 每個 symbol 的交易依日期排序（保險起見）
    for (const s of Object.keys(txBySymbol)) {
      txBySymbol[s].sort((a, b) => a.date - b.date);
    }

    const symbols = Object.keys(txBySymbol);
    if (symbols.length === 0) {
      return res.status(404).json({ message: 'No symbols found from transactions' });
    }

    // 4) 下載所有標的的歷史價（同一期間、同一 interval）
    const yfOpts = { period1: startDate, period2: endDate, interval };
    const priceMapBySymbol = {}; // { AAPL: Map<'YYYY-MM-DD', close> }
    const dateSet = new Set();   // 統一的日期集合（字串 YYYY-MM-DD）

    const toDateKeyUTC = (d) => {
      const yyyy = d.getUTCFullYear();
      const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(d.getUTCDate()).padStart(2, '0');
      return `${yyyy}-${mm}-${dd}`;
    };

    // 下載價格（並建立每檔的 date->close map，同時蒐集所有日期）
    // 台股裸代號（0050、00830…）在 Yahoo 查不到，需依序嘗試 .TW / .TWO
    await Promise.all(symbols.map(async (symbol) => {
      const candidates = buildSymbolCandidates(symbol, currencyBySymbol[symbol]);
      let lastError = null;

      for (const candidate of candidates) {
        try {
          const chart = await yahooFinance.chart(candidate, yfOpts);
          const quotes = chart?.quotes || [];
          if (quotes.length === 0) {
            lastError = new Error('No quotes returned');
            continue;
          }

          const map = new Map();
          for (const q of quotes) {
            if (q.close == null || !q.date) continue;
            const dk = toDateKeyUTC(new Date(q.date));
            map.set(dk, Number(q.close));
            dateSet.add(dk);
          }
          priceMapBySymbol[symbol] = map;

          if (candidate !== symbol) {
            console.log(`[holdings-chart] Resolved ${symbol} -> ${candidate}`);
          }

          // TODO: 若要支援 split 對 shares 的影響，可處理 chart.events?.splits
          // 依你的資料源是否另有 split 入帳，再決定是否在此調整持股。
          return;
        } catch (e) {
          lastError = e;
        }
      }

      // 單一 symbol 失敗不讓整體失敗，但列警示
      console.warn(
        `[holdings-chart] Failed to fetch chart for ${symbol} (tried: ${candidates.join(', ')}):`,
        lastError?.message || lastError
      );
      priceMapBySymbol[symbol] = new Map();
    }));

    // 沒有任何價格資料
    if (dateSet.size === 0) {
      return res.status(404).json({ message: 'No price data for the given period' });
    }

    // 5) 生成排序後的日期清單（使用價格的交易日，不含週末/休市）
    const dates = Array.from(dateSet).sort(); // 'YYYY-MM-DD' 字串排序即時間排序

    // 4-1) 基準的歷史價；日期對齊到持股的交易日，休市日沿用前一天
    // ponytail: 用 close 不用 adjclose，因為持股市值也沒算配息，兩邊才公平；要比含息報酬兩邊都得改
    let benchPrices = null;
    let benchCurrency = null;
    if (benchmark) {
      for (const candidate of buildSymbolCandidates(benchmark)) {
        try {
          const chart = await yahooFinance.chart(candidate, yfOpts);
          const raw = new Map();
          for (const q of chart?.quotes || []) {
            if (q.close != null && q.date) raw.set(toDateKeyUTC(new Date(q.date)), Number(q.close));
          }
          if (raw.size === 0) continue;
          benchPrices = ratesForDates([...new Set([...raw.keys(), ...dates])].sort(), raw);
          benchCurrency = String(chart.meta?.currency || 'USD').toUpperCase();
          break;
        } catch (e) {
          console.warn(`[holdings-chart] Failed to fetch benchmark ${candidate}:`, e?.message || e);
        }
      }
      if (!benchPrices) return res.status(502).json({ message: `No price data for benchmark ${benchmark}` });
      if (!SUPPORTED_CURRENCIES.includes(benchCurrency)) {
        return res.status(400).json({ message: `Unsupported benchmark currency ${benchCurrency}` });
      }
    }

    // 5-1) 持股幣別與輸出幣別不同時，逐一抓該幣別的歷史匯率（以 USD 為中介，每個幣別一條 XXX=X）
    const holdingCurrencies = [...symbols.map((s) => currencyBySymbol[s]), ...(benchCurrency ? [benchCurrency] : [])];
    const neededCurrencies = [...new Set([...holdingCurrencies, currency])]
      .filter((code) => code && code !== 'USD');
    const needsConversion = holdingCurrencies.some((code) => code !== currency);

    // Map<code, Map<dateKey, rate>>
    const fxByCurrency = new Map();
    if (needsConversion) {
      // 匯率往前多抓 10 天，期間第一天剛好是匯市假日時也有前一天可沿用
      const fxStart = new Date(startDate.getTime() - 10 * 86400000);

      await Promise.all(neededCurrencies.map(async (code) => {
        const raw = new Map();
        try {
          const fx = await yahooFinance.chart(fxSymbolOf(code), { ...yfOpts, period1: fxStart });
          for (const q of fx?.quotes || []) {
            if (q.close != null && q.date) raw.set(toDateKeyUTC(new Date(q.date)), Number(q.close));
          }
        } catch (e) {
          console.warn(`[holdings-chart] Failed to fetch FX history for ${code}:`, e?.message || e);
        }
        if (raw.size > 0) {
          fxByCurrency.set(code, ratesForDates([...new Set([...raw.keys(), ...dates])].sort(), raw));
        }
      }));

      // 少了任何一種幣別就無法正確加總，回錯誤比回一條錯的線好
      const missing = neededCurrencies.filter((code) => !fxByCurrency.has(code));
      if (missing.length > 0) {
        return res.status(502).json({ message: `No FX data for currency conversion: ${missing.join(', ')}` });
      }
    }

    // 6) 以「移動指標」方式累積每檔的持股，逐日計算 Portfolio 總市值
    const runningShares = {};  // { AAPL: 0, ... }
    const txIndex = {};        // { AAPL: 0, ... }
    const lastPrice = {};      // { AAPL: lastKnownClose, ... }

    for (const s of symbols) {
      runningShares[s] = 0;
      txIndex[s] = 0;
      lastPrice[s] = undefined;
    }

    // 把交易日期也轉成 'YYYY-MM-DD' 方便 <= 比較
    const txBySymbolDateKeyed = {};
    for (const s of symbols) {
      txBySymbolDateKeyed[s] = txBySymbol[s].map(t => ({
        ...t,
        dk: toDateKeyUTC(t.date)
      }));
    }

    const result = []; // [{ date, value, close, flow }]

    for (const dk of dates) {
      // 6-1) 先把「交易日 <= 當日」的交易吃進 runningShares，同時累計當日淨投入（買入付出、賣出收回，含手續費）
      const dayRates = ratesOnDate(fxByCurrency, dk);
      let dayFlow = 0;
      for (const s of symbols) {
        const list = txBySymbolDateKeyed[s];
        let idx = txIndex[s];
        while (idx < list.length && list[idx].dk <= dk) {
          const t = list[idx];
          if (t.type === 'buy') {
            runningShares[s] += t.shares;
            dayFlow += convert(t.shares * t.price + t.fee, currencyBySymbol[s], currency, dayRates);
          } else if (t.type === 'sell') {
            runningShares[s] -= t.shares;
            dayFlow -= convert(t.shares * t.price - t.fee, currencyBySymbol[s], currency, dayRates);
          } else {
            // 其他型別忽略，或依你的定義處理
          }
          idx++;
        }
        txIndex[s] = idx;
      }

      // 6-2) 計算當日 Portfolio 總市值 = Σ (shares × close)
      let dayValue = 0;

      for (const s of symbols) {
        const priceMap = priceMapBySymbol[s];
        let px = priceMap.get(dk);

        // 若該日該檔無價，沿用前一個已知價（forward fill）
        if (px == null) px = lastPrice[s];
        if (px == null) continue; // 仍然沒有就跳過

        lastPrice[s] = px;

        const shares = runningShares[s];
        if (!shares) continue;
        dayValue += convert(shares * px, currencyBySymbol[s], currency, dayRates);
      }

      // 輸出（保留兩位小數）
      const rounded = Math.round(dayValue * 100) / 100;
      // flow：當日淨投入（顯示幣別），前端算時間加權報酬（TWR）時用來扣掉資金進出
      result.push({ date: dk, value: rounded, close: rounded, flow: Math.round(dayFlow * 100) / 100 });
    }

    if (benchPrices) {
      const values = benchmarkValues(
        result.map((p) => p.flow),
        result.map((p) => convert(benchPrices.get(p.date), benchCurrency, currency, ratesOnDate(fxByCurrency, p.date))),
      );
      result.forEach((p, i) => { p.benchmark = values[i] == null ? null : Math.round(values[i] * 100) / 100; });
    }

    // 去掉第一筆買入前的 0 值前綴，中間的 0（例如全數賣出後空手）保留下來；
    // 整段都是 0 代表沒有任何可用價格，回空陣列讓前端顯示空狀態。
    const firstNonZero = result.findIndex(p => p.value !== 0);
    const trimmed = firstNonZero === -1 ? [] : result.slice(firstNonZero);

    return res.json(trimmed);
  } catch (error) {
    console.error('[holdings-chart] Error:', error);
    return res.status(500).json({ error: error?.message || 'Internal Server Error' });
  }
});

// 拿 user allocation 的歷史股價
router.get('/allocation-chart', async (req, res) => {
    const { uid, portfolio_id, period1, period2, interval = '1d' } = req.query;
    console.log('Received /api/yahooFinance/allocation-chart request:', req.query);
    if (!uid || !portfolio_id) {
      return res.status(400).json({ message: 'Missing required fields' });
    }
    try {
      const allocations = await prisma.allocation.findMany({
        where: { uid, portfolio_id: Number(portfolio_id) },
      });
      if (!allocations || allocations.length === 0) {
        return res.status(404).json({ message: 'No allocations found' });
      }
      const symbols = allocations.map(a => a.symbol);
      // console.log('Fetching data for symbols:', symbols);

      // 拉每一檔區間內的歷史股價
      const symbolDataArray = await Promise.all(symbols.map(async (symbol) => {
        return yahooFinance.chart(symbol, { period1, period2, interval });
      }));

      // console.log('Fetched symbol data:', symbolDataArray);
      
      const data = {};
      symbols.forEach((symbol, index) => {
        data[symbol] = symbolDataArray[index].quotes.map(quote => ({
          date: quote.date.toISOString().split('T')[0],
          close: quote.adjclose
        }));
      });

      // console.log('Allocation chart data:', data);

      res.json(
        data // 回傳格式為 { AAPL: [{ date: '2025-01-08', close: 123.45 }, ...], MSFT: [...], ... }
      );
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
});

// 單檔標的的產業權重：ETF 用 topHoldings.sectorWeightings，個股用 summaryProfile.sector（權重 1）；都沒有（債券、加密貨幣）回空陣列
// 個股的 'Financial Services' 轉成與 ETF 相同的 key 'financial_services'；'Real Estate' 在 ETF 是 'realestate'（無底線）
export const sectorWeightsOf = ({ summaryProfile, topHoldings } = {}) => {
  const fund = (topHoldings?.sectorWeightings || [])
    .flatMap(item => Object.entries(item))
    .filter(([, weight]) => weight > 0)
    .map(([sector, weight]) => ({ sector, weight }));
  if (fund.length) return fund;
  const sector = summaryProfile?.sector?.toLowerCase().replace(/ /g, '_').replace('real_estate', 'realestate');
  return sector ? [{ sector, weight: 1 }] : [];
};

// 單檔標的的公司持有（組合分析「公司持有排行」）：ETF 用 topHoldings.holdings（Yahoo 只給前十大），個股就是自己（權重 1），都沒有回空陣列
// ponytail: 沒代號的成分（部分債券）直接略過；同公司不同代號（2330.TW／TSM）不合併，要合併得另維護對照表
export const companyWeightsOf = (symbol, { summaryProfile, topHoldings } = {}) => {
  const fund = (topHoldings?.holdings || [])
    .filter(h => h.symbol && h.holdingPercent > 0)
    .map(h => ({ symbol: h.symbol, name: h.holdingName || '', weight: h.holdingPercent }));
  if (fund.length) return fund;
  return summaryProfile?.sector ? [{ symbol, name: '', weight: 1 }] : [];
};

// 多檔標的的產業權重與公司持有（資產明細「組合分析」用），回傳 { AAPL: { sectors: [{ sector, weight }], companies: [{ symbol, name, weight }] }, ... }；單檔失敗回空陣列不拖垮整批
// ponytail: 產業別幾乎不變，用行程內 Map 快取一天；不清過期項目，上限是「查過的不同代號數」，重啟即清空
const SECTOR_CACHE_MS = 86400000;
const sectorCache = new Map();
router.get('/sectors', async (req, res) => {
  const symbols = [...new Set(String(req.query.symbols || '').split(',').map(s => s.trim()).filter(Boolean))];
  if (!symbols.length || symbols.length > 100) return res.status(400).json({ message: 'symbols must list 1-100 symbols' });
  const entries = await Promise.all(symbols.map(async (symbol) => {
    const hit = sectorCache.get(symbol);
    if (hit && Date.now() - hit.at < SECTOR_CACHE_MS) return [symbol, hit.data];
    try {
      const summary = await yahooFinance.quoteSummary(symbol, { modules: ['summaryProfile', 'topHoldings'] });
      const data = { sectors: sectorWeightsOf(summary), companies: companyWeightsOf(symbol, summary) };
      sectorCache.set(symbol, { at: Date.now(), data });
      return [symbol, data];
    } catch (error) {
      console.warn(`sectors: ${symbol} failed`, error.message);
      return [symbol, { sectors: [], companies: [] }];
    }
  }));
  res.json(Object.fromEntries(entries));
});

// 公司財報摘要
router.get('/summary', async (req, res) => {
  const { symbol } = req.query;
  console.log('Received /api/yahooFinance/summary request:', req.query);
  // https://jsr.io/@gadicc/yahoo-finance2/doc/modules/quoteSummary
  const modules = ['assetProfile', 'summaryProfile', 'summaryDetail', 'financialData', 'defaultKeyStatistics', 'price']; // 可根據需要擴充
  try {
    const result = await yahooFinance.quoteSummary(symbol, { modules });
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ETF/基金產業配置與前十大持股（資產頁 treemap）
router.get('/fund-holdings', async (req, res) => {
  const { symbol } = req.query;
  if (!symbol) return res.status(400).json({ message: 'Missing required query param: symbol' });
  try {
    const { topHoldings } = await yahooFinance.quoteSummary(symbol, { modules: ['topHoldings'] });
    // Yahoo 的 sectorWeightings 是 [{ technology: 0.4 }, ...]，攤平成 [{ sector, weight }]
    const sectorWeightings = (topHoldings?.sectorWeightings || []).flatMap(item => Object.entries(item).map(([sector, weight]) => ({ sector, weight })));
    const holdings = (topHoldings?.holdings || []).map(h => ({ symbol: h.symbol, name: h.holdingName, weight: h.holdingPercent }));
    res.json({ sectorWeightings, holdings });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 熱門股票（Yahoo Trending tickers）
router.get('/trending', async (req, res) => {
    const { region = 'US', lang = 'en-US' } = req.query;
    console.log('Received /api/yahooFinance/trending request:', req.query);
  try {
    // schema 偶爾漂移，以無驗證模式抓原始結果避免整包失敗。
    const trendingResult = await yahooFinance.trendingSymbols(region, { count: 5, lang }, {
      validateResult: false,
    });

    const trendingQuotes = (Array.isArray(trendingResult?.quotes) ? trendingResult.quotes : [])
      .filter(item => item?.symbol)
      .slice(0, 5);

    const quoteResults = await Promise.allSettled(
      trendingQuotes.map(item =>
        yahooFinance.quoteCombine(item.symbol, undefined, { validateResult: false })
      )
    );

    const mergedQuotes = trendingQuotes.map((item, index) => {
      const quote = quoteResults[index]?.status === 'fulfilled'
        ? quoteResults[index].value
        : null;

      return {
        symbol: quote?.symbol || item.symbol,
        longname: quote?.longName || item.longName || item.longname || item.shortName || item.shortname || '',
        shortname: quote?.shortName || item.shortName || item.shortname || '',
        quoteType: quote?.quoteType || item.quoteType || item.typeDisp || '',
        assetType: item.typeDisp || item.assetType || quote?.quoteType || '',
        exchDisp: quote?.fullExchangeName || item.fullExchangeName || item.exchDisp || item.exchange || '',
        regularMarketPrice: quote?.regularMarketPrice ?? item.regularMarketPrice ?? null,
        regularMarketChange: quote?.regularMarketChange ?? item.regularMarketChange ?? null,
        regularMarketChangePercent: quote?.regularMarketChangePercent ?? item.regularMarketChangePercent ?? null,
        regularMarketPreviousClose: quote?.regularMarketPreviousClose ?? null,
        currency: quote?.currency || item.currency || '',
      };
    });

    res.json(mergedQuotes);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 推薦股票（單一 symbol）
router.get('/recommend', async (req, res) => {
    const { symbol } = req.query;
    console.log('Received /api/yahooFinance/recommend request:', req.query);
  try {
    const result = await yahooFinance.recommendationsBySymbol(symbol);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 推薦股票卡片（單一 symbol，聚合推薦 + quote）
router.get('/recommend/cards', async (req, res) => {
  const sourceSymbol = String(req.query.symbol || '').trim().toUpperCase();
  const limit = parseRecommendationLimit(req.query.limit);

  console.log('Received /api/yahooFinance/recommend/cards request:', req.query);

  if (!sourceSymbol) {
    return res.status(400).json({ message: 'Missing required query param: symbol' });
  }

  try {
    const recommendationResult = await yahooFinance.recommendationsBySymbol(sourceSymbol);
    const rawRecommendations = Array.isArray(recommendationResult?.recommendedSymbols)
      ? recommendationResult.recommendedSymbols
      : [];

    const dedupeSet = new Set([sourceSymbol]);
    const candidates = [];

    rawRecommendations.forEach((item) => {
      const recSymbol = String(item?.symbol || '').trim().toUpperCase();
      const recScore = toFiniteNumber(item?.score);

      if (!recSymbol || recScore === null || dedupeSet.has(recSymbol)) {
        return;
      }

      dedupeSet.add(recSymbol);
      candidates.push({ symbol: recSymbol, score: recScore });
    });

    const selected = candidates
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    const settled = await Promise.allSettled(selected.map(async (item) => ({
      ...await buildRecommendationCard(item),
      ...(req.query.spark && { spark: await fetchSessionCloses(item.symbol) }),
    })));

    const recommendations = [];
    const warnings = [];

    settled.forEach((result, index) => {
      const currentSymbol = selected[index]?.symbol || '';

      if (result.status === 'fulfilled') {
        recommendations.push(result.value);
        return;
      }

      warnings.push({
        symbol: currentSymbol,
        message: result.reason?.message || 'Failed to build recommendation card',
      });
    });

    return res.json({
      sourceSymbol,
      limit,
      recommendations,
      warnings,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

// Portfolio Expansion Ideas：依持股推薦相似標的，依平均相似度排序
// 用法：GET /api/yahooFinance/recommend/symbols?symbols=AAPL,MSFT,GOOG&limit=10
router.get('/recommend/symbols', async (req, res) => {
    const { symbols, limit = 10 } = req.query;
    console.log('Received /api/yahooFinance/recommend/symbols request:', req.query);
    if (!symbols) {
      return res.status(400).json({ message: 'Missing required query param: symbols' });
    }
    const portfolio = symbols.split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    if (portfolio.length === 0) {
      return res.status(400).json({ message: 'symbols must contain at least one value' });
    }
  try {
    const recommendations = await yahooFinance.recommendationsBySymbol(portfolio);

    const allRecs = new Map();
    recommendations.forEach(result => {
      result.recommendedSymbols.forEach(rec => {
        if (!portfolio.includes(rec.symbol.toUpperCase())) {
          const existing = allRecs.get(rec.symbol) || { symbol: rec.symbol, totalScore: 0, count: 0 };
          existing.totalScore += rec.score;
          existing.count += 1;
          allRecs.set(rec.symbol, existing);
        }
      });
    });

    const sorted = Array.from(allRecs.values())
      .map(rec => ({ symbol: rec.symbol, avgScore: rec.totalScore / rec.count, appearsIn: rec.count }))
      .sort((a, b) => b.avgScore - a.avgScore)
      .slice(0, Number(limit));

    res.json({ portfolio, recommendations: sorted });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


const SCREENER_PRESETS = [
  'aggressive_small_caps',
  'conservative_foreign_funds',
  'day_gainers',
  'day_losers',
  'growth_technology_stocks',
  'high_yield_bond',
  'most_actives',
  'most_shorted_stocks',
  'portfolio_anchors',
  'small_cap_gainers',
  'solid_large_growth_funds',
  'solid_midcap_growth_funds',
  'top_mutual_funds',
  'undervalued_growth_stocks',
  'undervalued_large_caps',
];

// 列出所有可用的預設 Screener
router.get('/screener/presets', (req, res) => {
  res.json(SCREENER_PRESETS);
});

// 執行 Screener 篩選
// 用法：GET /api/yahooFinance/screener?scrIds=day_gainers&count=10&region=US&lang=en-US
router.get('/screener', async (req, res) => {
  const { scrIds = 'day_gainers', count = 25, region = 'US', lang = 'en-US' } = req.query;
  console.log('Received /api/yahooFinance/screener request:', req.query);

  if (!SCREENER_PRESETS.includes(scrIds)) {
    return res.status(400).json({
      message: `Invalid scrIds. Must be one of: ${SCREENER_PRESETS.join(', ')}`,
    });
  }

  try {
    const result = await yahooFinance.screener({
      scrIds,
      count: Number(count),
      region,
      lang,
    });
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

export default router;