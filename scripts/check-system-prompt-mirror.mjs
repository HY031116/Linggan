import { readFile, writeFile } from 'node:fs/promises';
import ts from 'typescript';

const root = process.cwd();
const sourcePath = `${root}/src/main/ipc/chat-context.ts`;
const mirrorPath = `${root}/src/prompts/system-prompt.md`;
const source = await readFile(sourcePath, 'utf8');
const mirror = await readFile(mirrorPath, 'utf8');
const ast = ts.createSourceFile(sourcePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
let promptNode;

function visit(node) {
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.name.text === 'SYSTEM_PROMPT' &&
    node.initializer &&
    ts.isObjectLiteralExpression(node.initializer)
  ) {
    const content = node.initializer.properties.find(
      (property) =>
        ts.isPropertyAssignment(property) &&
        ((ts.isIdentifier(property.name) && property.name.text === 'content') ||
          (ts.isStringLiteral(property.name) && property.name.text === 'content')),
    );
    if (!content || !ts.isPropertyAssignment(content)) {
      throw new Error('SYSTEM_PROMPT.content was not found');
    }
    promptNode = content.initializer;
  }
  ts.forEachChild(node, visit);
}

visit(ast);
if (!promptNode) throw new Error('SYSTEM_PROMPT declaration was not found');
if (!ts.isNoSubstitutionTemplateLiteral(promptNode)) {
  throw new Error('SYSTEM_PROMPT.content must remain a plain template literal for mirror validation');
}

const mirrorBody = mirror.replace(/^<!--[\s\S]*?-->\s*/, '').trim();
const normalize = (value) => value.replace(/\r\n?/g, '\n').split('\n').map((line) => line.trim()).filter(Boolean).join('\n');
const runtimePrompt = normalize(promptNode.text);
const documentedPrompt = normalize(mirrorBody);

if (process.argv.includes('--write')) {
  const header = mirror.match(/^<!--[\s\S]*?-->/)?.[0] ?? '';
  await writeFile(mirrorPath, `${header}\n\n${promptNode.text.trimEnd()}\n`, 'utf8');
  process.stdout.write('Updated system-prompt.md from SYSTEM_PROMPT.\n');
  process.exit(0);
}

if (runtimePrompt !== documentedPrompt) {
  const expectedLines = runtimePrompt.split('\n');
  const actualLines = documentedPrompt.split('\n');
  const limit = Math.max(expectedLines.length, actualLines.length);
  let mismatch = 0;
  while (mismatch < limit && expectedLines[mismatch] === actualLines[mismatch]) mismatch++;
  throw new Error(
    `SYSTEM_PROMPT mirror differs at line ${mismatch + 1}: source=${JSON.stringify(expectedLines[mismatch] ?? '<EOF>')}, mirror=${JSON.stringify(actualLines[mismatch] ?? '<EOF>')}`,
  );
}

process.stdout.write(`SYSTEM_PROMPT mirror matches (${runtimePrompt.split('\n').length} lines).\n`);
