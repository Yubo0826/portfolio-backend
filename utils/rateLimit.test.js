// node utils/rateLimit.test.js
import assert from 'node:assert/strict';
import { rateLimit } from './rateLimit.js';

const call = (limit, ip) => {
  let status = 200;
  const res = { set() {}, status(s) { status = s; return this; }, json() {} };
  limit({ headers: { 'x-real-ip': ip }, socket: {} }, res, () => {});
  return status;
};

const limit = rateLimit(2, 50);
assert.deepEqual([call(limit, 'a'), call(limit, 'a'), call(limit, 'a')], [200, 200, 429]);
assert.equal(call(limit, 'b'), 200, '別的 IP 不受影響');
await new Promise(r => setTimeout(r, 70));
assert.equal(call(limit, 'a'), 200, '時間窗過後重新計數');

console.log('rateLimit ok');
