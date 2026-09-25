import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeDatabase, initDatabase, run } from '../src/main/db.js';
import { setDataPath, getConfig, saveConfig, type Config } from '../src/config/index.js';
import { buildContextMessages, SYSTEM_PROMPT } from '../src/main/ipc/chat-context.js';
import type { ConversationState } from '../src/main/ipc/conversation-state.js';
import { registerBuiltinTools } from '../src/agents/builtin-tools.js';
import { resetTools } from '../src/agents/tools.js';
import { ContextNotebook } from '../src/services/context-notebook.js';
import { resetLLMProvider } from '../src/services/llm.js';
import { runAgentStream } from '../src/agents/agent.js';
import { setConversationSkills } from '../src/agents/skills/skill-registry.js';
import { writeSkillFile } from '../src/agents/skills/skill-loader.js';
import { loadEvaluationFixture } from '../src/services/evaluation-fixture.js';

const SAFE_TOOLS = [
  'get_current_project',
  'list_documents',
  'get_document',
  'use_skill',
  'check_consistency',
  'check_terminology',
  'analyze_coverage',
  'recall_memory',
  'search_context_history',
  'read_context_history',
  'record_context_note',
] as const;
const REPEATS = 2;
let outputReservation: string | undefined;
let outputCompleted = false;
let activeAbortController: AbortController | null = null;
let interruptionSignal: NodeJS.Signals | 'timeout' | null = null;
let maxRunTimer: ReturnType<typeof setTimeout> | undefined;

const requestInterruption = (reason: NodeJS.Signals | 'timeout'): void => {
  interruptionSignal = reason;
  activeAbortController?.abort();
};

process.on('SIGINT', () => requestInterruption('SIGINT'));
process.on('SIGTERM', () => requestInterruption('SIGTERM'));
const PROVIDERS = new Set([
  'deepseek',
  'zhipu',
  'moonshot',
  'qwen',
  'doubao',
  'siliconflow',
  'openai',
  'gemini',
  'xai',
  'openrouter',
  'ollama',
  'custom',
]);

type Args = Record<string, string>;
const parseArgs = (argv: string[]): Args => {
  const parsed: Args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key?.startsWith('--') || !value || value.startsWith('--')) {
      throw new Error('参数必须是 --name value 成对形式');
    }
    if (parsed[key]) throw new Error(`重复参数：${key}`);
    parsed[key] = value;
  }
  return parsed;
};
const positiveInt = (value: string | undefined, label: string): number => {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${label} 必须是正整数`);
  return parsed;
};
const redactError = (error: unknown, secret: string): string => {
  const message = error instanceof Error ? error.message : String(error);
  return (secret ? message.replaceAll(secret, '[REDACTED]') : message).slice(0, 500);
};

const main = async (): Promise<void> => {
  const args = parseArgs(process.argv.slice(2));
  const required = [
    '--fixture',
    '--provider',
    '--model',
    '--base-url',
    '--max-llm-requests',
    '--max-output-tokens',
    '--max-estimated-tokens',
    '--output',
    '--variant',
    '--context-window',
  ];
  for (const key of required) if (!args[key]) throw new Error(`缺少参数 ${key}`);
  const fixture = loadEvaluationFixture(path.resolve(args['--fixture']));
  const providerArg = args['--provider'];
  if (!PROVIDERS.has(providerArg)) throw new Error(`不支持的 Provider：${providerArg}`);
  const provider = providerArg as Config['llm']['provider'];
  const model = args['--model'].trim();
  if (!model) throw new Error('--model 不能为空');
  const baseUrl = new URL(args['--base-url']);
  if (baseUrl.protocol !== 'https:' && baseUrl.protocol !== 'http:') {
    throw new Error('--base-url 必须使用 http 或 https');
  }
  if (baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
    throw new Error('--base-url 不允许包含用户信息、查询参数或片段');
  }
  const normalizedBaseUrl = baseUrl.toString().replace(/\/$/, '');
  const maxLLMRequests = positiveInt(args['--max-llm-requests'], '--max-llm-requests');
  const maxOutputTokens = positiveInt(args['--max-output-tokens'], '--max-output-tokens');
  const maxEstimatedTokens = positiveInt(args['--max-estimated-tokens'], '--max-estimated-tokens');
  const contextWindow = positiveInt(args['--context-window'], '--context-window');
  const maxIterationsPerTask =
    args['--max-iterations-per-task'] === undefined
      ? 8
      : positiveInt(args['--max-iterations-per-task'], '--max-iterations-per-task');
  if (maxIterationsPerTask > 8) throw new Error('--max-iterations-per-task 最大为 8');
  const maxRunDurationSeconds =
    args['--max-run-duration-seconds'] === undefined
      ? 1_800
      : positiveInt(args['--max-run-duration-seconds'], '--max-run-duration-seconds');
  if (maxRunDurationSeconds > 86_400) {
    throw new Error('--max-run-duration-seconds 最大为 86400');
  }
  const temperature = args['--temperature'] === undefined ? 0.7 : Number(args['--temperature']);
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    throw new Error('--temperature 必须在 0 至 2 之间');
  }
  const apiKey =
    provider === 'ollama'
      ? process.env.LINGGAN_EVAL_API_KEY || ''
      : process.env.LINGGAN_EVAL_API_KEY;
  if (provider !== 'ollama' && !apiKey) {
    throw new Error('远程 Provider 需要显式设置 LINGGAN_EVAL_API_KEY 环境变量');
  }

  const repoRoot = fs.realpathSync(process.cwd());
  const outputPath = path.resolve(args['--output']);
  const outputRelative = path.relative(repoRoot, outputPath);
  if (
    outputRelative === '' ||
    (!outputRelative.startsWith(`..${path.sep}`) &&
      outputRelative !== '..' &&
      !path.isAbsolute(outputRelative))
  ) {
    throw new Error('--output 必须位于仓库目录之外，避免原始回答意外进入 Git');
  }
  if (fs.existsSync(outputPath)) throw new Error('--output 文件已存在；为保护既有结果，不覆盖');
  const checkpointPath = `${outputPath}.tmp`;
  if (fs.existsSync(checkpointPath))
    throw new Error('--output 检查点文件已存在；为保护既有结果，不覆盖');
  const variant = args['--variant'].trim();
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(variant))
    throw new Error('--variant 仅允许字母、数字、下划线和连字符');
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const realOutputParent = fs.realpathSync(path.dirname(outputPath));
  const realOutputRelative = path.relative(repoRoot, realOutputParent);
  if (
    realOutputRelative === '' ||
    (!realOutputRelative.startsWith(`..${path.sep}`) &&
      realOutputRelative !== '..' &&
      !path.isAbsolute(realOutputRelative))
  ) {
    throw new Error('--output 的真实父目录必须位于仓库之外');
  }
  fs.writeFileSync(outputPath, '', { encoding: 'utf8', flag: 'wx' });
  outputReservation = outputPath;

  // Prevent ambient application credentials or external-tool keys from leaking into this run.
  process.env.LLM_API_KEY = '';
  process.env.LLM_BASE_URL = '';
  process.env.LLM_MODEL = '';
  process.env.TAVILY_API_KEY = '';

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'linggan-agent-eval-'));
  const requestEvents: Array<Record<string, unknown>> = [];
  const results: Array<Record<string, unknown>> = [];
  let databaseInitialized = false;
  let requestCount = 0;
  let estimatedTokenReservation = 0;
  let stopAfterFailure = false;
  let activeTaskSnapshot: Record<string, unknown> | null = null;
  const createdAt = new Date().toISOString();
  const writeSnapshot = (runStatus: 'running' | 'finished' | 'interrupted'): void => {
    const snapshot = {
      schemaVersion: 1,
      mode: 'live',
      runStatus,
      variant,
      createdAt,
      updatedAt: new Date().toISOString(),
      config: {
        provider,
        model,
        baseUrl: normalizedBaseUrl,
        temperature,
        contextWindow,
        maxOutputTokensPerRequest: maxOutputTokens,
        maxIterationsPerTask,
        maxRunDurationSeconds,
        maxLLMRequests,
        maxEstimatedTokens,
        estimatedTokenReservation,
        requestCount,
        allowedTools: [...SAFE_TOOLS, 'breakdown_game'],
        externalToolsEnabled: false,
      },
      fixture: {
        projectHash: createHash('sha256').update(fixture.project.name).digest('hex'),
        manifestSha256: createHash('sha256')
          .update(fs.readFileSync(path.join(fixture.fixtureRoot, 'manifest.json')))
          .digest('hex'),
        documentCount: fixture.documents.length,
        documentHashes: fixture.documents.map(({ id, sha256, sizeBytes }) => ({
          id,
          sha256,
          sizeBytes,
        })),
        approvedKeySettingIds: fixture.keySettings.map((setting) => setting.id),
        skills: fixture.skills.map(({ id, sha256, sizeBytes }) => ({ id, sha256, sizeBytes })),
      },
      requestEvents,
      tasks: activeTaskSnapshot ? [...results, activeTaskSnapshot] : results,
    };
    fs.writeFileSync(checkpointPath, JSON.stringify(snapshot, null, 2), {
      encoding: 'utf8',
      flag: 'wx',
    });
    fs.renameSync(checkpointPath, outputPath);
  };
  try {
    setDataPath(tempRoot);
    const config = getConfig();
    saveConfig({
      llm: {
        ...config.llm,
        provider,
        api_key: apiKey || '',
        base_url: normalizedBaseUrl,
        model,
        temperature,
        max_tokens: maxOutputTokens,
        context_window: contextWindow,
        providers: {},
      },
      tavily: { api_key: '' },
    });
    resetLLMProvider();
    await initDatabase();
    databaseInitialized = true;

    const projectId = 'evaluation-fixture';
    const projectDocsDir = path.join(tempRoot, 'project-documents');
    fs.mkdirSync(projectDocsDir, { recursive: true });
    run('INSERT INTO projects (id, name, description, docs_dir) VALUES (?, ?, ?, ?)', [
      projectId,
      `fixture-${createHash('sha256').update(fixture.project.name).digest('hex').slice(0, 12)}`,
      fixture.project.description,
      projectDocsDir,
    ]);
    for (const document of fixture.documents) {
      const filePath = path.join(projectDocsDir, `${document.id}.md`);
      fs.writeFileSync(filePath, document.content, 'utf8');
      run(
        'INSERT INTO documents (id, project_id, title, template_id, file_path, word_count) VALUES (?, ?, ?, ?, ?, ?)',
        [document.id, projectId, document.title, '', filePath, document.content.length],
      );
    }
    for (const setting of fixture.keySettings) {
      run(
        `INSERT INTO key_settings
          (id, project_id, key, concept, value, value_type, unit, source_doc_id, source_section, source_quote, verified_by_user, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))`,
        [
          setting.id,
          projectId,
          setting.key,
          setting.concept,
          setting.value,
          setting.valueType,
          setting.unit,
          setting.sourceDocumentId,
          setting.sourceSection,
          setting.sourceQuote,
        ],
      );
    }
    for (const skill of fixture.skills) {
      writeSkillFile(skill.id, skill.id, 'X0 evaluation fixture skill', skill.content);
    }

    resetTools();
    registerBuiltinTools();
    const tasks = fixture.tasks.flatMap((task) =>
      Array.from({ length: REPEATS }, (_, repeat) => ({ task, repeat: repeat + 1 })),
    );
    maxRunTimer = setTimeout(() => requestInterruption('timeout'), maxRunDurationSeconds * 1_000);
    for (const { task, repeat } of tasks) {
      if (stopAfterFailure || requestCount >= maxLLMRequests || interruptionSignal) break;
      const conversationId = `eval-${task.id}-${repeat}`;
      run('INSERT INTO conversations (id, project_id, title) VALUES (?, ?, ?)', [
        conversationId,
        projectId,
        `fixture-${task.id}-${repeat}`,
      ]);
      const skillIds = fixture.skills.map((skill) => skill.id);
      setConversationSkills(conversationId, skillIds);
      const permissionMode = task.type === 'review' ? 'ask' : 'edit';
      const attachedDocIds = task.type === 'review' ? task.targetDocumentIds : [];
      const taskPrompt =
        task.type === 'review' && task.reviewCriteria.trim()
          ? [task.prompt, '评审标准：', task.reviewCriteria].join('\n\n')
          : task.prompt;
      const conversation: ConversationState = {
        messages: [
          { role: 'system', content: SYSTEM_PROMPT.content },
          { role: 'user', content: taskPrompt },
        ],
        guideState: null,
        guideMode: 'none',
        templateId: '',
        conversationId,
        projectId,
        permissionMode,
        attachedDocIds,
        attachedFilePaths: [],
        abortController: null,
        lastCreatedDocId: null,
        lastUpdatedDocIds: [],
        activeSkillIds: skillIds,
      };
      const messages = buildContextMessages(conversation, projectId, undefined, {
        manageHistory: true,
      });
      const allowedTools = [
        ...SAFE_TOOLS,
        ...(task.type === 'breakdown' ? ['breakdown_game'] : []),
      ];
      const systemContent = String(
        messages.find((message) => message.role === 'system')?.content ?? '',
      );
      const directSkillInjection =
        fixture.skills.reduce((total, skill) => total + skill.content.length, 0) <= 4_000;
      const injectedSkillIds = directSkillInjection
        ? fixture.skills
            .filter((skill) => systemContent.includes(skill.content.trim()))
            .map((skill) => skill.id)
        : [];
      const catalogSkillIds = directSkillInjection ? [] : skillIds;
      const taskRequests: Array<Record<string, unknown>> = [];
      const taskTools: Array<Record<string, unknown>> = [];
      const toolStartedAt = new Map<string, number>();
      const startedAt = Date.now();
      const taskAbortController = new AbortController();
      activeAbortController = taskAbortController;
      activeTaskSnapshot = {
        taskId: task.id,
        taskType: task.type,
        repeat,
        allowedTools,
        skillMode: directSkillInjection ? 'direct' : 'catalog',
        injectedSkillIds,
        catalogSkillIds,
        systemChars: systemContent.length,
        status: 'running',
        toolTrace: taskTools,
        requests: taskRequests,
      };
      writeSnapshot('running');
      const onRequest = (event: {
        phase: 'start' | 'finish';
        index: number;
        kind: 'agent' | 'context_note';
        promptTokens?: number;
        completionTokens?: number;
        maxOutputTokens: number;
        estimated?: boolean;
      }) => {
        if (event.phase === 'start') {
          const reservation = (event.promptTokens || 0) + event.maxOutputTokens;
          if (estimatedTokenReservation + reservation > maxEstimatedTokens) {
            throw new Error('Estimated token budget reached before provider request');
          }
          requestCount += 1;
          estimatedTokenReservation += reservation;
        }
        const record = { ...event };
        requestEvents.push(record);
        taskRequests.push(record);
        writeSnapshot('running');
      };
      const onStatus = (status: {
        phase: string;
        toolName?: string;
        toolId?: string;
        toolData?: Record<string, unknown>;
      }) => {
        if (!status.toolName || !status.toolId) return;
        if (status.phase === 'tool_start') {
          if (!toolStartedAt.has(status.toolId)) toolStartedAt.set(status.toolId, Date.now());
        } else if (status.phase === 'tool_call') {
          const started = toolStartedAt.get(status.toolId) ?? Date.now();
          taskTools.push({
            name: status.toolName,
            success: status.toolData?.success === true,
            durationMs: Date.now() - started,
          });
          writeSnapshot('running');
        }
      };
      try {
        const remainingRequests = maxLLMRequests - requestCount;
        const result = await runAgentStream(
          messages,
          {
            contextNotebook: new ContextNotebook(),
            projectId,
            conversationId,
            permissionMode,
            attachedDocIds,
          },
          () => {},
          {
            maxIterations: Math.min(maxIterationsPerTask, remainingRequests),
            maxLLMRequests: remainingRequests,
            maxOutputTokensPerRequest: maxOutputTokens,
            temperature,
            signal: taskAbortController.signal,
            allowedTools,
            onLLMRequest: onRequest,
          },
          onStatus,
        );
        results.push({
          taskId: task.id,
          taskType: task.type,
          repeat,
          allowedTools,
          skillMode: directSkillInjection ? 'direct' : 'catalog',
          injectedSkillIds,
          catalogSkillIds,
          systemChars: systemContent.length,
          status: interruptionSignal ? 'interrupted' : 'complete',
          output: result.content,
          finishReason: result.finishReason,
          iterations: result.iterations,
          toolCalls: result.toolCalls,
          usedTools: result.usedTools,
          toolTrace: taskTools,
          requests: taskRequests,
          tokenUsage: result.tokenUsage,
          elapsedMs: Date.now() - startedAt,
        });
        activeTaskSnapshot = null;
        activeAbortController = null;
        writeSnapshot('running');
      } catch (error) {
        results.push({
          taskId: task.id,
          taskType: task.type,
          repeat,
          allowedTools,
          skillMode: directSkillInjection ? 'direct' : 'catalog',
          injectedSkillIds,
          catalogSkillIds,
          systemChars: systemContent.length,
          status: interruptionSignal ? 'interrupted' : 'failed',
          error: redactError(error, apiKey || ''),
          toolTrace: taskTools,
          requests: taskRequests,
          elapsedMs: Date.now() - startedAt,
        });
        activeTaskSnapshot = null;
        activeAbortController = null;
        writeSnapshot('running');
        stopAfterFailure = true;
      }
    }

    writeSnapshot(interruptionSignal ? 'interrupted' : 'finished');
    outputCompleted = true;
    if (interruptionSignal) {
      process.exitCode =
        interruptionSignal === 'SIGINT' ? 130 : interruptionSignal === 'SIGTERM' ? 143 : 124;
    }
    console.log(
      JSON.stringify({ output: outputPath, taskRuns: results.length, requestCount, mode: 'live' }),
    );
  } finally {
    clearTimeout(maxRunTimer);
    try {
      if (databaseInitialized) await closeDatabase();
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }
};

main().catch((error: unknown) => {
  if (outputReservation && !outputCompleted) {
    try {
      const checkpoint = JSON.parse(fs.readFileSync(outputReservation, 'utf8')) as {
        runStatus?: string;
      };
      if (checkpoint.runStatus !== 'running' && checkpoint.runStatus !== 'finished') {
        fs.rmSync(outputReservation, { force: true });
      }
    } catch {
      fs.rmSync(outputReservation, { force: true });
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  console.error(message.slice(0, 500));
  process.exitCode = 1;
});
