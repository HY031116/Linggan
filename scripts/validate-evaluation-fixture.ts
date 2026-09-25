import { createHash } from 'node:crypto';
import { loadEvaluationFixture } from '../src/services/evaluation-fixture.js';

const fixturePath = process.argv[2];
if (!fixturePath)
  throw new Error('用法：npx tsx scripts/validate-evaluation-fixture.ts <fixture 目录>');

const fixture = loadEvaluationFixture(fixturePath);
process.stdout.write(
  `${JSON.stringify(
    {
      schemaVersion: fixture.schemaVersion,
      projectNameSha256: createHash('sha256').update(fixture.project.name).digest('hex'),
      documents: fixture.documents.map(({ id, sha256, sizeBytes }) => ({ id, sha256, sizeBytes })),
      keySettings: fixture.keySettings.map(({ id, concept, sourceDocumentId }) => ({
        id,
        concept,
        sourceDocumentId,
      })),
      skills: fixture.skills.map(({ id, sha256, sizeBytes }) => ({ id, sha256, sizeBytes })),
      tasks: fixture.tasks.map(({ id, type, targetDocumentIds }) => ({
        id,
        type,
        targetDocumentIds,
      })),
      externalApiCalled: false,
    },
    null,
    2,
  )}\n`,
);
