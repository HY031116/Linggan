import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { closeDatabase, initDatabase, run, withTransaction } from '../src/main/db.js';
import { getDataPath, setDataPath } from '../src/config/index.js';
import { getProjectDocuments } from '../src/main/services/document.js';
import { createProject } from '../src/main/services/project.js';
import {
  createConversation,
  getMessagesByConversationId,
} from '../src/main/services/conversation.js';
import { createBackup, createBackupAsync } from '../src/main/services/backup.js';

const DOCUMENT_COUNTS = [1_000, 10_000];
const MESSAGE_COUNT = 1_000;
const BACKUP_FIXTURE_FILES_PER_PROJECT = 100;
const BACKUP_FIXTURE_BYTES = 4 * 1024;
const RUNS = 12;
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'linggan-c1-benchmark-'));
const startedAt = new Date().toISOString();
const elapsed = (start: number): number => Number((performance.now() - start).toFixed(2));
const memory = (): Record<string, number> => {
  const usage = process.memoryUsage();
  return {
    rssMiB: Number((usage.rss / 1024 / 1024).toFixed(1)),
    heapUsedMiB: Number((usage.heapUsed / 1024 / 1024).toFixed(1)),
    externalMiB: Number((usage.external / 1024 / 1024).toFixed(1)),
  };
};
const percentile = (values: number[], p: number): number => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] ?? 0;
};

for (const key of ['LLM_API_KEY', 'LLM_BASE_URL', 'LLM_MODEL', 'TAVILY_API_KEY']) {
  delete process.env[key];
}
setDataPath(dataRoot);

const report: Record<string, unknown> = {
  startedAt,
  machine: {
    platform: `${process.platform} ${os.release()}`,
    arch: process.arch,
    node: process.version,
    cpu: os.cpus()[0]?.model ?? 'unknown',
    logicalCpus: os.cpus().length,
    totalMemoryMiB: Math.round(os.totalmem() / 1024 / 1024),
  },
  workload: {
    documentCounts: DOCUMENT_COUNTS,
    messages: `${MESSAGE_COUNT} × ${Buffer.byteLength('长对话设计上下文。'.repeat(128))}-byte UTF-8 text`,
    backupFilesPerProject: BACKUP_FIXTURE_FILES_PER_PROJECT,
    backupBytesPerFile: BACKUP_FIXTURE_BYTES,
    iterationsPerRead: RUNS,
    llmModel: 'not used',
    networkCalls: 0,
  },
};

try {
  const initStart = performance.now();
  await initDatabase();
  report.sqlJsDatabaseInitMs = elapsed(initStart);
  fs.writeFileSync(path.join(dataRoot, 'config.yaml'), 'benchmark: isolated\n', 'utf8');

  const projects: Array<{ id: string; name: string }> = [];
  for (const count of DOCUMENT_COUNTS) {
    const created = createProject(`C1 synthetic ${count}`);
    if (!created.ok) throw new Error(created.error);
    const project = created.project;
    projects.push({ id: project.id, name: project.name });
    const docsDir = path.join(dataRoot, 'projects', project.id);
    fs.mkdirSync(docsDir, { recursive: true });
    const documentBody = `# Synthetic design note\n\n${'机制与验收条件。'.repeat(24)}\n`;

    const seedStart = performance.now();
    withTransaction(() => {
      for (let index = 0; index < count; index++) {
        const title = `Benchmark ${String(index).padStart(5, '0')}`;
        const filePath = path.join(docsDir, `${title}.md`);
        run(
          'INSERT INTO documents (id, project_id, title, template_id, file_path, word_count) VALUES (?, ?, ?, ?, ?, ?)',
          [`bench_${count}_${index}`, project.id, title, '', filePath, documentBody.length],
        );
      }
    });
    const fixtureDir = path.join(dataRoot, 'projects', project.id, 'benchmark-fixtures');
    fs.mkdirSync(fixtureDir, { recursive: true });
    const filler = 'x'.repeat(BACKUP_FIXTURE_BYTES);
    for (let index = 0; index < BACKUP_FIXTURE_FILES_PER_PROJECT; index++) {
      fs.writeFileSync(path.join(fixtureDir, `fixture-${index}.md`), filler, 'utf8');
    }
    report[`seed${count}DocsMs`] = elapsed(seedStart);
  }

  const conversation = createConversation(projects[0].id, 'C1 synthetic long conversation');
  const messageBody = '长对话设计上下文。'.repeat(128);
  withTransaction(() => {
    for (let index = 0; index < MESSAGE_COUNT; index++) {
      run(
        'INSERT INTO messages (id, conversation_id, role, content, token_count) VALUES (?, ?, ?, ?, ?)',
        [
          `bench_message_${index}`,
          conversation.id,
          index % 2 ? 'assistant' : 'user',
          messageBody,
          1_000,
        ],
      );
    }
  });

  const beforeMeasurements = memory();
  const listReadMs: Record<string, { p50: number; p95: number; rows: number }> = {};
  for (const count of DOCUMENT_COUNTS) {
    const project = projects.find((item) => item.name.endsWith(String(count)));
    if (!project) throw new Error(`Missing ${count}-document project`);
    const samples: number[] = [];
    let rowCount = 0;
    for (let iteration = 0; iteration < RUNS; iteration++) {
      const started = performance.now();
      rowCount = getProjectDocuments(project.id).length;
      samples.push(elapsed(started));
    }
    listReadMs[String(count)] = {
      p50: Number(percentile(samples, 0.5).toFixed(2)),
      p95: Number(percentile(samples, 0.95).toFixed(2)),
      rows: rowCount,
    };
  }

  const historyStart = performance.now();
  const loadedMessages = getMessagesByConversationId(conversation.id);
  const longHistoryReadMs = elapsed(historyStart);

  const syncEventLoop = monitorEventLoopDelay({ resolution: 10 });
  syncEventLoop.enable();
  await new Promise((resolve) => setTimeout(resolve, 40));
  const syncBackupStart = performance.now();
  const syncBackup = createBackup('manual');
  const syncBackupMs = elapsed(syncBackupStart);
  await new Promise((resolve) => setTimeout(resolve, 40));
  syncEventLoop.disable();

  const asyncEventLoop = monitorEventLoopDelay({ resolution: 10 });
  asyncEventLoop.enable();
  await new Promise((resolve) => setTimeout(resolve, 40));
  const asyncBackupStart = performance.now();
  const asyncBackup = await createBackupAsync('manual');
  const asyncBackupMs = elapsed(asyncBackupStart);
  await new Promise((resolve) => setTimeout(resolve, 40));
  asyncEventLoop.disable();

  report.measurements = {
    documentListReadMs: listReadMs,
    longHistoryReadMs: { elapsed: longHistoryReadMs, messages: loadedMessages.length },
    backup: {
      sync: {
        elapsedMs: syncBackupMs,
        sizeMiB: syncBackup ? Number((syncBackup.sizeBytes / 1024 / 1024).toFixed(2)) : null,
        partial: syncBackup?.partial ?? null,
      },
      worker: {
        elapsedMs: asyncBackupMs,
        sizeMiB: asyncBackup ? Number((asyncBackup.sizeBytes / 1024 / 1024).toFixed(2)) : null,
        partial: asyncBackup?.partial ?? null,
      },
      copiedProjectFiles: BACKUP_FIXTURE_FILES_PER_PROJECT * projects.length,
    },
    eventLoopDelayMs: {
      syncBackup: {
        p99: Number((syncEventLoop.percentile(99) / 1e6).toFixed(2)),
        max: Number((syncEventLoop.max / 1e6).toFixed(2)),
      },
      workerBackup: {
        p99: Number((asyncEventLoop.percentile(99) / 1e6).toFixed(2)),
        max: Number((asyncEventLoop.max / 1e6).toFixed(2)),
      },
    },
    memoryBeforeReadsAndBackup: beforeMeasurements,
    memoryAfterReadsAndBackup: memory(),
  };
  console.log(JSON.stringify(report, null, 2));
} finally {
  await closeDatabase();
  fs.rmSync(dataRoot, { recursive: true, force: true });
}
