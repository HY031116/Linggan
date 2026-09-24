import { parentPort } from 'node:worker_threads';

try {
  await fetch('https://example.invalid/worker-probe');
} catch {
  parentPort?.postMessage('blocked');
}
