import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadEvaluationFixture } from '../src/services/evaluation-fixture.js';

const roots: string[] = [];

const createFixture = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `linggan-eval-fixture-${process.pid}-`));
  roots.push(root);
  const documents = Array.from({ length: 10 }, (_, index) => {
    const id = `doc-${index + 1}`;
    const relativePath = `documents/${id}.md`;
    fs.mkdirSync(path.dirname(path.join(root, relativePath)), { recursive: true });
    const quote = index === 0 ? '角色初始生命值为 100 点。' : `设计说明 ${index + 1}。`;
    fs.writeFileSync(path.join(root, relativePath), `# 文档 ${index + 1}\n\n${quote}\n`, 'utf8');
    return { id, title: `文档 ${index + 1}`, path: relativePath };
  });
  fs.mkdirSync(path.join(root, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(root, 'skills', 'review.md'), '# 评审技能\n\n核对依据。\n', 'utf8');
  const manifest = {
    schemaVersion: 1,
    project: { name: '脱敏评测项目', description: '仅用于结构校验' },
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
      { id: 'task-review', type: 'review', prompt: '评审指定文档。', targetDocumentIds: ['doc-1'] },
      {
        id: 'task-breakdown',
        type: 'breakdown',
        prompt: '拆解已上线游戏。',
        targetDocumentIds: [],
      },
    ],
  };
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return { root, manifest };
};

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('loadEvaluationFixture', () => {
  it('validates the 3 task types and returns exact content hashes without invoking a model', () => {
    const { root } = createFixture();
    const fixture = loadEvaluationFixture(root);
    expect(fixture.documents).toHaveLength(10);
    expect(fixture.tasks.map((task) => task.type).sort()).toEqual(['breakdown', 'draft', 'review']);
    expect(fixture.skills[0].content).toContain('核对依据');
    expect(fixture.documents[0].sha256).toBe(
      createHash('sha256').update(fixture.documents[0].content, 'utf8').digest('hex'),
    );
  });

  it('rejects duplicate document and skill paths', () => {
    const { root, manifest } = createFixture();
    manifest.documents[1].path = manifest.documents[0].path;
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest), 'utf8');
    expect(() => loadEvaluationFixture(root)).toThrow(/重复项/);
  });

  it('rejects traversal paths before reading files', () => {
    const { root, manifest } = createFixture();
    manifest.documents[0].path = '../outside.md';
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest), 'utf8');
    expect(() => loadEvaluationFixture(root)).toThrow(/相对路径/);
  });

  it('requires a human-approved setting with a quote present in its source document', () => {
    const { root, manifest } = createFixture();
    manifest.keySettings[0].sourceQuote = '并不存在的原文';
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest), 'utf8');
    expect(() => loadEvaluationFixture(root)).toThrow(/未在来源文档中精确匹配/);
  });

  it('rejects an incomplete sample set or a missing task category', () => {
    const { root, manifest } = createFixture();
    manifest.documents.pop();
    manifest.tasks[2].type = 'draft';
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest), 'utf8');
    expect(() => loadEvaluationFixture(root)).toThrow();
  });

  it('rejects unapproved KeySettings', () => {
    const { root, manifest } = createFixture();
    manifest.keySettings[0].approved = false;
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest), 'utf8');
    expect(() => loadEvaluationFixture(root)).toThrow();
  });
  it.each(['document', 'skill'] as const)(
    'rejects %s symlinks that resolve outside the fixture root',
    (kind) => {
      const { root, manifest } = createFixture();
      const outsideRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), `linggan-eval-fixture-outside-${process.pid}-`),
      );
      roots.push(outsideRoot);
      fs.writeFileSync(path.join(outsideRoot, 'outside.md'), '# 不应读取的外部文件\n', 'utf8');
      const linkPath = path.join(root, 'escape');
      fs.symlinkSync(outsideRoot, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      if (kind === 'document') manifest.documents[0].path = 'escape/outside.md';
      else manifest.skills[0].path = 'escape/outside.md';
      fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest), 'utf8');
      expect(() => loadEvaluationFixture(root)).toThrow(/符号链接指向根目录之外/);
    },
  );
});
