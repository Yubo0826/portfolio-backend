// 每個 IP 每分鐘最多 max 次請求，超過回 429。每次呼叫 rateLimit() 各自計數
// ponytail: 固定時間窗、計數存在行程內；開多個實例時各算各的，需要共用再換 Redis。
// IPv6 使用者可在自己的網段內換 IP 繞過，真的遇到再改成以 /64 計數
export const rateLimit = (max, windowMs = 60000) => {
  let hits = new Map();
  let resetAt = 0;
  return (req, res, next) => {
    const now = Date.now();
    if (now >= resetAt) {
      hits = new Map(); // 整批清空，Map 不會無限長大
      resetAt = now + windowMs;
    }
    // Railway 把客戶端 IP 放在 X-Real-IP；本機沒有代理，用連線 IP
    const ip = req.headers['x-real-ip'] || req.socket.remoteAddress;
    const count = (hits.get(ip) || 0) + 1;
    hits.set(ip, count);
    if (count <= max) return next();
    res.set('Retry-After', String(Math.ceil((resetAt - now) / 1000)));
    res.status(429).json({ message: 'Too many requests, please try again later' });
  };
};
