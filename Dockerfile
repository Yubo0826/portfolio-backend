FROM node:24-slim

# Prisma 的查詢引擎需要 openssl，slim 映像檔預設沒有
RUN apt-get update -y \
  && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 先只複製依賴清單與 schema：程式碼改動時可沿用 npm ci 這層快取
# postinstall 會跑 prisma generate，所以 schema 要在 npm ci 之前
COPY package*.json ./
COPY prisma ./prisma
RUN npm ci

COPY . .

ENV NODE_ENV=production
EXPOSE 3000
USER node

# 啟動前套用尚未執行的 migration（已套用的會略過）
CMD ["sh", "-c", "npx prisma migrate deploy && node server.js"]
