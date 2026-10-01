import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

const roots: string[] = [];

const createFixture = (): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `linggan-agent-quality-${process.pid}-`));
  roots.push(root);
  const documents = Array.from({ length: 10 }, (_, index) => {
    const id = `doc-${index + 1}`;
    const relativePath = `documents/${id}.md`;
    fs.mkdirSync(path.join(root, 'documents'), { recursive: true });
    const quote = index === 0 ? '角色初始生命值为 100 点。' : `设计说明 ${index + 1}。`;
    fs.writeFileSync(path.join(root, relativePath), `# 文档 ${index + 1}\n\n${quote}\n`, 'utf8');
    return { id, title: `文档 ${index + 1}`, path: relativePath };
  });
  fs.mkdirSync(path.join(root, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(root, 'skills', 'review.md'), '# 评审技能\n\n核对依据。\n', 'utf8');
  fs.writeFileSync(
    path.join(root, 'manifest.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        project: { name: '脱敏预算测试项目', description: '预算闸门集成测试' },
        documents,
        keySettings: [
          {
            id: 'key-hp',
            key: '初始生命值',
            concept: 'initial_hp',
            value: '100',
            valueType: 'number',
            unit: '点',
            sourceDocumentId: 'doc-1',
            sourceSection: '角色属性',
            sourceQuote: '角色初始生命值为 100 点。',
            approved: true,
          },
        ],
        skills: [{ id: 'review-skill', path: 'skills/review.md' }],
        tasks: [
          { id: 'task-draft', type: 'draft', prompt: '撰写新案。', targetDocumentIds: [] },
          {
            id: 'task-review',
            type: 'review',
            prompt: '评审指定文档。',
            targetDocumentIds: ['doc-1'],
          },
          {
            id: 'task-breakdown',
            type: 'breakdown',
            prompt: '拆解已上线游戏。',
            targetDocumentIds: [],
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  return root;
};

const runHarness = (
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 20_000,
): Promise<{ code: number; out: string }> =>
  new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs'),
        path.join(process.cwd(), 'scripts', 'run-agent-quality.ts'),
        ...args,
      ],
      { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let output = '';
    const timeout = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
    child.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timeout);
      resolve({ code: code ?? -1, out: output });
    });
  });

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('run-agent-quality budget gate', () => {
  it('does not send a provider request when estimated token budget is exhausted', async () => {
    const fixture = createFixture();
    const outputRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), `linggan-agent-quality-output-${process.pid}-`),
    );
    roots.push(outputRoot);
    const outputPath = path.join(outputRoot, 'result.json');
    let requestCount = 0;
    const server = http.createServer((_request, response) => {
      requestCount += 1;
      response.writeHead(500);
      response.end();
    });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });

    try {
      const address = server.address() as AddressInfo;
      const { code, out } = await runHarness(
        [
          '--fixture',
          fixture,
          '--provider',
          'openai',
          '--model',
          'budget-test-model',
          '--base-url',
          `http://127.0.0.1:${address.port}/v1`,
          '--temperature',
          '0.7',
          '--context-window',
          '256000',
          '--max-iterations-per-task',
          '5',
          '--max-llm-requests',
          '6',
          '--max-output-tokens',
          '32',
          '--max-estimated-tokens',
          '1',
          '--variant',
          'budget-gate-test',
          '--output',
          outputPath,
        ],
        { ...process.env, LINGGAN_EVAL_API_KEY: 'unit-test-secret' },
      );

      expect(code, out).toBe(0);
      expect(requestCount).toBe(0);
      expect(out).toContain('"requestCount":0');
      const result = JSON.parse(fs.readFileSync(outputPath, 'utf8')) as {
        config: {
          requestCount: number;
          estimatedTokenReservation: number;
          maxIterationsPerTask: number;
        };
        runStatus: string;
        tasks: Array<{ status: string; deliveryStatus: string; error: string }>;
      };
      expect(result.config.requestCount).toBe(0);
      expect(result.config.estimatedTokenReservation).toBe(0);
      expect(result.config.maxIterationsPerTask).toBe(5);
      expect(result.runStatus).toBe('partial');
      expect(result.tasks[0]).toMatchObject({
        status: 'failed',
        deliveryStatus: 'error',
        error: 'Estimated token budget reached before provider request',
      });
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }, 30_000);

  it('resumes an interrupted checkpoint without repeating completed samples', async () => {
    const fixture = createFixture();
    const outputRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), `linggan-agent-quality-resume-${process.pid}-`),
    );
    roots.push(outputRoot);
    const outputPath = path.join(outputRoot, 'resumed.json');
    const checkpointPath = path.join(outputRoot, 'interrupted.json');
    let requestCount = 0;
    let authorizationHeader: string | undefined;
    let persistedConfigAtRequest: string | undefined;
    const server = http.createServer((request, response) => {
      requestCount += 1;
      authorizationHeader = request.headers.authorization;
      for (const name of fs.readdirSync(os.tmpdir())) {
        if (!name.startsWith('linggan-agent-eval-')) continue;
        const configPath = path.join(os.tmpdir(), name, 'config.yaml');
        if (!fs.existsSync(configPath)) continue;
        const configText = fs.readFileSync(configPath, 'utf8');
        if (configText.includes('resume-test-model')) persistedConfigAtRequest = configText;
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: '续跑样本' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      );
    });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });

    try {
      const address = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${address.port}/v1`;
      const manifestText = fs.readFileSync(path.join(fixture, 'manifest.json'), 'utf8');
      const manifest = JSON.parse(manifestText) as {
        documents: Array<{ id: string; path: string }>;
        keySettings: Array<{ id: string }>;
        skills: Array<{ id: string; path: string }>;
      };
      const hashFile = (relativePath: string) => {
        const bytes = fs.readFileSync(path.join(fixture, relativePath));
        return {
          sha256: createHash('sha256').update(bytes).digest('hex'),
          sizeBytes: bytes.length,
        };
      };
      fs.writeFileSync(
        checkpointPath,
        JSON.stringify({
          schemaVersion: 1,
          mode: 'live',
          runStatus: 'interrupted',
          variant: 'resume-test',
          createdAt: new Date().toISOString(),
          config: {
            provider: 'openai',
            model: 'resume-test-model',
            baseUrl,
            temperature: 0.7,
            contextWindow: 256000,
            maxOutputTokensPerRequest: 32,
            maxIterationsPerTask: 1,
            maxLLMRequests: 6,
            maxEstimatedTokens: 100000,
            estimatedTokenReservation: 0,
            requestCount: 0,
          },
          fixture: {
            manifestSha256: createHash('sha256').update(manifestText).digest('hex'),
            documentHashes: manifest.documents.map((document) => ({
              id: document.id,
              ...hashFile(document.path),
            })),
            approvedKeySettingIds: manifest.keySettings.map((setting) => setting.id),
            skills: manifest.skills.map((skill) => ({ id: skill.id, ...hashFile(skill.path) })),
          },
          requestEvents: [],
          tasks: [
            { taskId: 'task-draft', repeat: 1, status: 'complete', output: 'previous sample' },
            { taskId: 'task-review', repeat: 1, status: 'interrupted', requests: [] },
          ],
        }),
        'utf8',
      );

      const run = await runHarness(
        [
          '--fixture',
          fixture,
          '--provider',
          'openai',
          '--model',
          'resume-test-model',
          '--base-url',
          baseUrl,
          '--temperature',
          '0.7',
          '--context-window',
          '256000',
          '--max-iterations-per-task',
          '1',
          '--max-llm-requests',
          '1',
          '--max-output-tokens',
          '32',
          '--max-estimated-tokens',
          '100000',
          '--variant',
          'resume-test',
          '--resume',
          checkpointPath,
          '--output',
          outputPath,
        ],
        { ...process.env, LINGGAN_EVAL_API_KEY: 'unit-test-secret' },
      );

      expect(run.code, run.out).toBe(0);
      expect(requestCount).toBe(1);
      expect(authorizationHeader).toBe('Bearer unit-test-secret');
      expect(persistedConfigAtRequest).toBeDefined();
      expect(persistedConfigAtRequest).not.toContain('unit-test-secret');
      const rawOutput = fs.readFileSync(outputPath, 'utf8');
      expect(rawOutput).not.toContain('unit-test-secret');
      const result = JSON.parse(rawOutput) as {
        runStatus: string;
        resumedFrom: { priorRunStatus: string; priorAttemptCount: number };
        priorAttempts: Array<{ taskId: string; status: string }>;
        config: { requestCount: number };
        tasks: Array<{ taskId: string; repeat: number; status: string; output?: string }>;
      };
      expect(result.runStatus).toBe('partial');
      expect(result.resumedFrom).toMatchObject({
        priorRunStatus: 'interrupted',
        priorAttemptCount: 1,
      });
      expect(result.priorAttempts).toContainEqual(
        expect.objectContaining({ taskId: 'task-review', status: 'interrupted' }),
      );
      expect(result.config.requestCount).toBe(1);
      expect(result.tasks).toEqual([
        expect.objectContaining({ taskId: 'task-draft', repeat: 1, output: 'previous sample' }),
        expect.objectContaining({ taskId: 'task-draft', repeat: 2, status: 'complete' }),
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }, 30_000);

  it('records a redacted checkpoint and cleans up after the run deadline', async () => {
    const fixture = createFixture();
    const outputRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), `linggan-agent-quality-output-${process.pid}-`),
    );
    roots.push(outputRoot);
    const outputPath = path.join(outputRoot, 'interrupted.json');
    const existingEvalRoots = new Set(
      fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('linggan-agent-eval-')),
    );
    let requestCount = 0;
    const server = http.createServer((_request, response) => {
      requestCount += 1;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.flushHeaders();
    });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });

    try {
      const address = server.address() as AddressInfo;
      const run = await runHarness(
        [
          '--fixture',
          fixture,
          '--provider',
          'openai',
          '--model',
          'checkpoint-test-model',
          '--base-url',
          `http://127.0.0.1:${address.port}/v1`,
          '--temperature',
          '0.7',
          '--context-window',
          '256000',
          '--max-iterations-per-task',
          '5',
          '--max-run-duration-seconds',
          '5',
          '--max-llm-requests',
          '6',
          '--max-output-tokens',
          '32',
          '--max-estimated-tokens',
          '100000',
          '--variant',
          'checkpoint-test',
          '--output',
          outputPath,
        ],
        { ...process.env, LINGGAN_EVAL_API_KEY: 'unit-test-secret' },
        15_000,
      );

      expect(run.code).toBe(124);
      expect(requestCount).toBe(1);
      const rawCheckpoint = fs.readFileSync(outputPath, 'utf8');
      expect(rawCheckpoint).not.toContain('unit-test-secret');
      const checkpoint = JSON.parse(rawCheckpoint) as {
        runStatus: string;
        config: {
          requestCount: number;
          maxIterationsPerTask: number;
          maxRunDurationSeconds: number;
        };
        requestEvents: Array<{ phase: string }>;
        tasks: Array<{ status: string; taskId: string }>;
      };
      expect(checkpoint.runStatus).toBe('interrupted');
      expect(checkpoint.config.requestCount).toBe(1);
      expect(checkpoint.config.maxIterationsPerTask).toBe(5);
      expect(checkpoint.config.maxRunDurationSeconds).toBe(5);
      expect(checkpoint.requestEvents).toContainEqual(expect.objectContaining({ phase: 'start' }));
      expect(checkpoint.tasks[0].taskId).toBe('task-draft');
      expect(checkpoint.tasks[0].status).toBe('interrupted');
      expect(
        fs
          .readdirSync(os.tmpdir())
          .filter((name) => name.startsWith('linggan-agent-eval-') && !existingEvalRoots.has(name)),
      ).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      for (const name of fs
        .readdirSync(os.tmpdir())
        .filter(
          (candidate) =>
            candidate.startsWith('linggan-agent-eval-') && !existingEvalRoots.has(candidate),
        )) {
        const evalRoot = path.join(os.tmpdir(), name);
        roots.push(evalRoot);
      }
    }
  }, 30_000);
});
