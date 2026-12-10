/**
 * 全量打包的 worker 入口。
 *
 * 打包 100+ 个会话要几十秒 CPU，同步跑在 Host 主进程会卡住整个 UI，
 * 因此由 worker_threads 承担；结果通过 postMessage 回主线程。
 */
import { parentPort, workerData } from 'node:worker_threads';
import { pack } from './engine.js';

try {
  const result = pack(workerData.options);
  parentPort.postMessage({ ok: true, result });
} catch (error) {
  parentPort.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
}
