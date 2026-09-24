import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

const logPath = process.env.LINGGAN_TEST_NETWORK_LOG;
const reject = (target) => {
  if (logPath) fs.appendFileSync(logPath, `${target}\n`, 'utf-8');
  throw new Error(`测试 Worker 禁止真实网络请求：${target}`);
};
globalThis.fetch = (input) => {
  const target = input instanceof URL ? input.href : String(input);
  return Promise.reject(reject(target));
};
for (const [protocol, client] of [
  ['http:', http],
  ['https:', https],
]) {
  client.request = (...args) => reject(`${protocol}${String(args[0])}`);
  client.get = (...args) => reject(`${protocol}${String(args[0])}`);
}
syncBuiltinESMExports();
