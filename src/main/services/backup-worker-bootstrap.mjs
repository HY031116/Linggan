// Start from a native ESM entry, register tsx in this worker thread, then load the TypeScript worker.
// This avoids Node 20 platform differences when preloading tsx for a .ts Worker entry point.
import { register } from 'tsx/esm/api';

await register();
await import('./backup-worker.ts');
