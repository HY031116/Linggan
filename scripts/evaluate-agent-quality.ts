import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setDataPath } from '../src/config/index.js';
import { closeDatabase, initDatabase, run } from '../src/main/db.js';
import { setConversationSkills } from '../src/agents/skills/skill-registry.js';
import { writeSkillFile } from '../src/agents/skills/skill-loader.js';
import type { ConversationState } from '../src/main/ipc/conversation-state.js';
import { buildContextMessages, SYSTEM_PROMPT } from '../src/main/ipc/chat-context.js';
import { loadEvaluationFixture } from '../src/services/evaluation-fixture.js';

const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== '--dry-run') {
  console.error('用法：npm run evaluate:agent-quality -- --dry-run <fixture 目录>');
  process.exitCode = 2;
} else {
  const fixture = loadEvaluationFixture(path.resolve(args[1]));
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'linggan-eval-dry-run-'));
  let databaseInitialized = false;
  try {
    setDataPath(tempRoot);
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

    const taskResults = [];
    for (const task of fixture.tasks) {
      const conversationId = `eval-${task.id}`;
      run('INSERT INTO conversations (id, project_id, title) VALUES (?, ?, ?)', [
        conversationId,
        projectId,
        `fixture-${task.id}`,
      ]);
      setConversationSkills(
        conversationId,
        fixture.skills.map((skill) => skill.id),
      );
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
        permissionMode: 'ask',
        attachedDocIds: task.type === 'review' ? task.targetDocumentIds : [],
        attachedFilePaths: [],
        abortController: null,
        lastCreatedDocId: null,
        lastUpdatedDocIds: [],
        activeSkillIds: fixture.skills.map((skill) => skill.id),
      };

      const messages = buildContextMessages(conversation, projectId, undefined, {
        manageHistory: true,
      });
      const systemContent = String(
        messages.find((message) => message.role === 'system')?.content ?? '',
      );
      const activeSkillChars = fixture.skills.reduce(
        (total, skill) => total + skill.content.length,
        0,
      );
      const directInjection = activeSkillChars <= 4_000;
      const injectedSkillIds = directInjection
        ? fixture.skills
            .filter((skill) => systemContent.includes(skill.content.trim()))
            .map((skill) => skill.id)
        : [];
      if (directInjection && injectedSkillIds.length !== fixture.skills.length) {
        throw new Error(`task ${task.id}: 直接注入技能正文与预期不符`);
      }
      if (!directInjection && !systemContent.includes('# 可用技能目录')) {
        throw new Error(`task ${task.id}: 超预算技能未生成目录`);
      }

      taskResults.push({
        id: task.id,
        type: task.type,
        contextMessageCount: messages.length,
        systemChars: systemContent.length,
        attachedDocumentCount: conversation.attachedDocIds.length,
        skillMode: directInjection ? 'direct' : 'catalog',
        injectedSkillIds,
        catalogSkillIds: directInjection ? [] : fixture.skills.map((skill) => skill.id),
      });
    }

    console.log(
      JSON.stringify(
        {
          mode: 'dry-run',
          modelApiCalled: false,
          externalToolsCalled: false,
          projectHash: createHash('sha256').update(fixture.project.name).digest('hex'),
          fixture: {
            documentCount: fixture.documents.length,
            documentHashes: fixture.documents.map(({ id, sha256, sizeBytes }) => ({
              id,
              sha256,
              sizeBytes,
            })),
            approvedKeySettingIds: fixture.keySettings.map((setting) => setting.id),
            skills: fixture.skills.map(({ id, sha256, sizeBytes }) => ({ id, sha256, sizeBytes })),
          },
          tasks: taskResults,
        },
        null,
        2,
      ),
    );
  } finally {
    try {
      if (databaseInitialized) await closeDatabase();
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}
