import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_TOTAL_FIXTURE_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_DOCUMENT_BYTES = 20 * 1024 * 1024;

const relativeMarkdownPath = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !value.includes('\0') &&
      !path.isAbsolute(value) &&
      !path.win32.isAbsolute(value) &&
      !value.split(/[\\/]+/).some((segment) => segment === '..' || segment === '.'),
    '文件路径必须是 fixture 根目录内的相对路径',
  )
  .refine((value) => path.extname(value).toLowerCase() === '.md', 'fixture 文档必须使用 .md 文件');

const EvaluationFixtureManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    project: z.object({
      name: z.string().trim().min(1).max(200),
      description: z.string().max(4_000).default(''),
    }),
    documents: z
      .array(
        z.object({
          id: z.string().regex(SAFE_ID),
          title: z.string().trim().min(1).max(200),
          path: relativeMarkdownPath,
        }),
      )
      .min(10)
      .max(15),
    keySettings: z
      .array(
        z.object({
          id: z.string().regex(SAFE_ID),
          key: z.string().trim().min(1).max(100),
          concept: z.string().trim().min(1).max(120),
          value: z.string().min(1).max(500),
          valueType: z.enum(['number', 'formula', 'enum', 'string']).default('string'),
          unit: z.string().max(60).default(''),
          sourceDocumentId: z.string().regex(SAFE_ID),
          sourceSection: z.string().max(200).default(''),
          sourceQuote: z.string().min(1).max(2_000),
          approved: z.literal(true),
        }),
      )
      .min(1),
    skills: z
      .array(
        z.object({
          id: z.string().regex(SAFE_ID),
          path: relativeMarkdownPath,
        }),
      )
      .min(1)
      .max(20),
    tasks: z
      .array(
        z.object({
          id: z.string().regex(SAFE_ID),
          type: z.enum(['draft', 'review', 'breakdown']),
          prompt: z.string().trim().min(1).max(20_000),
          targetDocumentIds: z.array(z.string().regex(SAFE_ID)).default([]),
          reviewCriteria: z.string().max(4_000).default(''),
        }),
      )
      .length(3),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const unique = (values: string[], field: string) => {
      const seen = new Set<string>();
      values.forEach((value, index) => {
        if (seen.has(value)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field, index],
            message: `${field} 中存在重复项`,
          });
        }
        seen.add(value);
      });
    };
    unique(
      manifest.documents.map((document) => document.id),
      'documents',
    );
    unique(
      manifest.skills.map((skill) => skill.id),
      'skills',
    );
    unique(
      manifest.tasks.map((task) => task.id),
      'tasks',
    );
    unique(
      manifest.keySettings.map((setting) => setting.id),
      'keySettings',
    );
    unique(
      manifest.keySettings.map((setting) => setting.concept),
      'keySettings',
    );

    unique(
      [
        ...manifest.documents.map((document) => document.path),
        ...manifest.skills.map((skill) => skill.path),
      ],
      'fixturePaths',
    );
    const documentIds = new Set(manifest.documents.map((document) => document.id));
    for (const [index, setting] of manifest.keySettings.entries()) {
      if (!documentIds.has(setting.sourceDocumentId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['keySettings', index, 'sourceDocumentId'],
          message: '关键设定来源文档必须存在于 fixture',
        });
      }
    }
    for (const [index, task] of manifest.tasks.entries()) {
      if (task.type === 'review' && task.targetDocumentIds.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['tasks', index, 'targetDocumentIds'],
          message: '评审任务必须指定目标文档',
        });
      }
      if (task.targetDocumentIds.some((id) => !documentIds.has(id))) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['tasks', index, 'targetDocumentIds'],
          message: '任务目标文档 ID 必须存在于 fixture',
        });
      }
    }
    const taskTypes = manifest.tasks.map((task) => task.type);
    if (new Set(taskTypes).size !== 3) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['tasks'],
        message: '必须各包含一项 draft、review、breakdown 任务',
      });
    }
  });

export type EvaluationFixtureManifest = z.infer<typeof EvaluationFixtureManifestSchema>;

export type EvaluationFixture = Omit<EvaluationFixtureManifest, 'documents' | 'skills'> & {
  fixtureRoot: string;
  documents: Array<
    EvaluationFixtureManifest['documents'][number] & {
      content: string;
      sha256: string;
      sizeBytes: number;
    }
  >;
  skills: Array<
    EvaluationFixtureManifest['skills'][number] & {
      content: string;
      sha256: string;
      sizeBytes: number;
    }
  >;
};

const resolveFixtureFile = (fixtureRoot: string, relativePath: string): string => {
  const root = fs.realpathSync(fixtureRoot);
  const candidate = path.resolve(root, relativePath);
  const lexicalRelative = path.relative(root, candidate);
  if (
    lexicalRelative === '..' ||
    lexicalRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(lexicalRelative)
  ) {
    throw new Error(`fixture 文件路径越界：${relativePath}`);
  }
  const actual = fs.realpathSync(candidate);
  const actualRelative = path.relative(root, actual);
  if (
    actualRelative === '..' ||
    actualRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(actualRelative)
  ) {
    throw new Error(`fixture 符号链接指向根目录之外：${relativePath}`);
  }
  if (!fs.statSync(actual).isFile()) throw new Error(`fixture 路径不是普通文件：${relativePath}`);
  return actual;
};

const readFixtureFile = (
  fixtureRoot: string,
  relativePath: string,
  maxBytes: number,
): { content: string; sha256: string; sizeBytes: number } => {
  const filePath = resolveFixtureFile(fixtureRoot, relativePath);
  const sizeBytes = fs.statSync(filePath).size;
  if (sizeBytes > maxBytes) throw new Error(`fixture 文件超过 ${maxBytes} 字节：${relativePath}`);
  const bytes = fs.readFileSync(filePath);
  const content = bytes.toString('utf8');
  return {
    content,
    sizeBytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
};

export const loadEvaluationFixture = (fixtureDirectory: string): EvaluationFixture => {
  const fixtureRoot = fs.realpathSync(fixtureDirectory);
  if (!fs.statSync(fixtureRoot).isDirectory()) throw new Error('fixture 路径必须是目录');
  const manifestPath = resolveFixtureFile(fixtureRoot, 'manifest.json');
  if (fs.statSync(manifestPath).size > MAX_MANIFEST_BYTES) {
    throw new Error(`fixture manifest exceeds ${MAX_MANIFEST_BYTES} bytes`);
  }
  const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown;
  const manifest = EvaluationFixtureManifestSchema.parse(raw);
  const documentContents = manifest.documents.map((document) => ({
    ...document,
    ...readFixtureFile(fixtureRoot, document.path, MAX_DOCUMENT_BYTES),
  }));
  const totalDocumentBytes = documentContents.reduce(
    (sum, document) => sum + document.sizeBytes,
    0,
  );
  if (totalDocumentBytes > MAX_TOTAL_DOCUMENT_BYTES) {
    throw new Error(`fixture 文档合计超过 ${MAX_TOTAL_DOCUMENT_BYTES} 字节`);
  }
  const documents = documentContents;
  const documentById = new Map(documents.map((document) => [document.id, document]));
  for (const setting of manifest.keySettings) {
    const source = documentById.get(setting.sourceDocumentId);
    if (!source?.content.includes(setting.sourceQuote)) {
      throw new Error(`关键设定 ${setting.id} 的 sourceQuote 未在来源文档中精确匹配`);
    }
  }
  const skills = manifest.skills.map((skill) => ({
    ...skill,
    ...readFixtureFile(fixtureRoot, skill.path, MAX_DOCUMENT_BYTES),
  }));
  const totalFixtureBytes =
    totalDocumentBytes + skills.reduce((sum, skill) => sum + skill.sizeBytes, 0);
  if (totalFixtureBytes > MAX_TOTAL_FIXTURE_BYTES) {
    throw new Error(`fixture 文档与技能合计超过 ${MAX_TOTAL_FIXTURE_BYTES} 字节`);
  }
  return { ...manifest, fixtureRoot, documents, skills };
};
