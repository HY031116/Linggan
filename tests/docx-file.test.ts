import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  Document as WordDocument,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
} from 'docx';
import JSZip from 'jszip';
import {
  DOMParser,
  XMLSerializer,
  type Document as XmlDocument,
  type Element as XmlElement,
  type Node as XmlNode,
} from '@xmldom/xmldom';

const mocks = vi.hoisted(() => ({
  projectRoot: '',
}));

vi.mock('../src/main/services/project.js', () => ({
  validateProjectRootIsolation: () => ({ ok: true }),
  getProjectById: (projectId: string) =>
    projectId === 'proj_test' ? { id: projectId, docs_dir: mocks.projectRoot } : null,
}));

import { ProjectFileError } from '../src/main/services/project-file.js';
import {
  editDocxFile,
  readDocxFile,
  type DocxEditInput,
  validateDocxBuffer,
} from '../src/services/structured-files/docx-file.js';

const expectProjectFileError = async (
  action: () => unknown | Promise<unknown>,
  code: string,
): Promise<void> => {
  try {
    await action();
    throw new Error(`预期抛出 ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(ProjectFileError);
    expect((error as ProjectFileError).code).toBe(code);
  }
};

const makeCell = (text: string): TableCell =>
  new TableCell({ children: [new Paragraph({ children: [new TextRun(text)] })] });

const writeComplexDocx = async (filePath: string): Promise<void> => {
  const document = new WordDocument({
    sections: [
      {
        children: [
          new Paragraph({
            children: [
              new TextRun('跨'),
              new TextRun({ text: 'run', bold: true }),
              new TextRun('替换目标'),
            ],
          }),
          new Paragraph({ children: [new TextRun({ text: '保留段落', italics: true })] }),
          new Table({
            rows: [
              new TableRow({ children: [makeCell('键'), makeCell('值')] }),
              new TableRow({ children: [makeCell('生命'), makeCell('100')] }),
            ],
          }),
        ],
      },
    ],
  });
  const zip = await JSZip.loadAsync(await Packer.toBuffer(document));
  zip.file('customXml/linggan-preserve.xml', '<linggan><keep>true</keep></linggan>');
  fs.writeFileSync(
    filePath,
    await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
  );
};

const readZipPart = async (filePath: string, part: string): Promise<Buffer> => {
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
  const entry = zip.file(part);
  if (!entry) throw new Error(`ZIP part missing: ${part}`);
  return entry.async('nodebuffer');
};

const WORD_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

const findWordAncestor = (node: XmlNode, localName: string): XmlElement => {
  for (let current: XmlNode | null = node; current; current = current.parentNode) {
    if (
      current.nodeType === 1 &&
      current.namespaceURI === WORD_NS &&
      current.localName === localName
    ) {
      return current as XmlElement;
    }
  }
  throw new Error(`ancestor not found: ${localName}`);
};

const wrapInContentControl = (document: XmlDocument, element: XmlElement): void => {
  const parent = element.parentNode;
  if (!parent) throw new Error('content control target parent missing');
  const sdt = document.createElementNS(WORD_NS, 'w:sdt');
  const content = document.createElementNS(WORD_NS, 'w:sdtContent');
  parent.replaceChild(sdt, element);
  sdt.appendChild(content);
  content.appendChild(element);
};

const mutateDocumentXml = async (
  filePath: string,
  mutate: (document: XmlDocument, textElement: XmlElement) => void,
  targetText = '生命',
): Promise<void> => {
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
  const part = zip.file('word/document.xml');
  if (!part) throw new Error('document.xml missing');
  const document = new DOMParser().parseFromString(await part.async('string'), 'application/xml');
  const textNodes = document.getElementsByTagNameNS(WORD_NS, 't');
  let target: XmlElement | null = null;
  for (let index = 0; index < textNodes.length; index += 1) {
    if (textNodes.item(index)?.textContent === targetText) {
      target = textNodes.item(index);
      break;
    }
  }
  if (!target) throw new Error(`text not found: ${targetText}`);
  mutate(document, target);
  zip.file('word/document.xml', new XMLSerializer().serializeToString(document));
  fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
};

describe('DOCX 项目文件读写', () => {
  beforeEach(() => {
    mocks.projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'linggan-docx-file-'));
  });

  afterEach(() => {
    fs.rmSync(mocks.projectRoot, { recursive: true, force: true });
  });

  it('从内容块创建 DOCX，并按段落/表格行读取', async () => {
    const created = await editDocxFile('proj_test', 'design.docx', {
      operation: 'create',
      blocks: [
        { type: 'paragraph', text: '战斗设计', style: 'title' },
        { type: 'paragraph', text: '核心循环说明', style: 'body' },
        {
          type: 'table',
          rows: [
            ['参数', '数值'],
            ['生命', '100'],
          ],
        },
      ],
    });

    expect(created.path).toBe('design.docx');
    expect(created.sha256).toMatch(/^[a-f0-9]{64}$/);
    const read = await readDocxFile('proj_test', 'design.docx');
    expect(read.totalBlocks).toBe(4);
    expect(read.blocks[0]).toMatchObject({
      blockIndex: 0,
      type: 'paragraph',
      text: '战斗设计',
    });
    expect(read.blocks[1]).toMatchObject({ type: 'paragraph', text: '核心循环说明' });
    expect(read.blocks[2]).toEqual({
      blockIndex: 2,
      type: 'table_row',
      tableIndex: 0,
      rowIndex: 0,
      cells: ['参数', '数值'],
    });
    expect(read.nextBlock).toBeNull();
  });

  it('精确替换跨多个 w:r 的文字，并保留正文外 ZIP 部件', async () => {
    const filePath = path.join(mocks.projectRoot, 'complex.docx');
    await writeComplexDocx(filePath);
    const customBefore = await readZipPart(filePath, 'customXml/linggan-preserve.xml');
    const stylesBefore = await readZipPart(filePath, 'word/styles.xml');
    const before = await readDocxFile('proj_test', 'complex.docx');
    expect(before.blocks[0]).toMatchObject({ type: 'paragraph', text: '跨run替换目标' });

    const edited = await editDocxFile('proj_test', 'complex.docx', {
      operation: 'replace_text',
      expectedSha256: before.sha256,
      oldText: '跨run替换目标',
      newText: '替换完成',
    });
    expect(edited.replacements).toBe(1);

    const after = await readDocxFile('proj_test', 'complex.docx');
    expect(after.blocks[0]).toMatchObject({ type: 'paragraph', text: '替换完成' });
    expect(after.blocks[1]).toMatchObject({ type: 'paragraph', text: '保留段落' });
    expect(await readZipPart(filePath, 'customXml/linggan-preserve.xml')).toEqual(customBefore);
    expect(await readZipPart(filePath, 'word/styles.xml')).toEqual(stylesBefore);
  });

  it('一次线性写回同段内跨 run 的多处匹配', async () => {
    const filePath = path.join(mocks.projectRoot, 'replace-all.docx');
    const document = new WordDocument({
      sections: [
        {
          children: [
            new Paragraph({
              children: [new TextRun('ab'), new TextRun('ca'), new TextRun('bc')],
            }),
          ],
        },
      ],
    });
    fs.writeFileSync(filePath, await Packer.toBuffer(document));
    const before = await readDocxFile('proj_test', 'replace-all.docx');

    const edited = await editDocxFile('proj_test', 'replace-all.docx', {
      operation: 'replace_text',
      expectedSha256: before.sha256,
      oldText: 'abc',
      newText: 'X',
      replaceAll: true,
    });

    expect(edited.replacements).toBe(2);
    expect((await readDocxFile('proj_test', 'replace-all.docx')).blocks[0]).toMatchObject({
      text: 'XX',
    });
  });

  it('按 table/row/column 定点修改单元格，并保留其他单元格', async () => {
    const filePath = path.join(mocks.projectRoot, 'table.docx');
    await writeComplexDocx(filePath);
    const before = await readDocxFile('proj_test', 'table.docx');

    await editDocxFile('proj_test', 'table.docx', {
      operation: 'set_table_cell',
      expectedSha256: before.sha256,
      tableIndex: 0,
      rowIndex: 1,
      columnIndex: 1,
      newText: '150',
    });

    const after = await readDocxFile('proj_test', 'table.docx');
    const rows = after.blocks.filter((block) => block.type === 'table_row');
    expect(rows).toEqual([
      { blockIndex: 2, type: 'table_row', tableIndex: 0, rowIndex: 0, cells: ['键', '值'] },
      { blockIndex: 3, type: 'table_row', tableIndex: 0, rowIndex: 1, cells: ['生命', '150'] },
    ]);
  });

  it('按 block_index 修改段落并支持分页读取', async () => {
    const filePath = path.join(mocks.projectRoot, 'paragraph.docx');
    await writeComplexDocx(filePath);
    const before = await readDocxFile('proj_test', 'paragraph.docx', 1, 1);
    expect(before.blocks).toEqual([{ blockIndex: 1, type: 'paragraph', text: '保留段落' }]);
    expect(before.nextBlock).toBe(2);

    await editDocxFile('proj_test', 'paragraph.docx', {
      operation: 'set_paragraph',
      expectedSha256: before.sha256,
      blockIndex: 1,
      newText: '新段落内容',
    });
    const after = await readDocxFile('proj_test', 'paragraph.docx');
    expect(after.blocks[1]).toEqual({
      blockIndex: 1,
      type: 'paragraph',
      text: '新段落内容',
    });
  });

  it('拒绝歧义替换、错误索引和陈旧 SHA-256', async () => {
    await editDocxFile('proj_test', 'errors.docx', {
      operation: 'create',
      blocks: [
        { type: 'paragraph', text: '重复词' },
        { type: 'paragraph', text: '重复词' },
      ],
    });
    const before = await readDocxFile('proj_test', 'errors.docx');

    await expectProjectFileError(
      () =>
        editDocxFile('proj_test', 'errors.docx', {
          operation: 'replace_text',
          expectedSha256: before.sha256,
          oldText: '重复词',
          newText: '唯一词',
        }),
      'AMBIGUOUS_TEXT',
    );
    await expectProjectFileError(
      () =>
        editDocxFile('proj_test', 'errors.docx', {
          operation: 'set_paragraph',
          expectedSha256: before.sha256,
          blockIndex: 99,
          newText: '越界',
        }),
      'BLOCK_NOT_FOUND',
    );
    await expectProjectFileError(
      () =>
        editDocxFile('proj_test', 'errors.docx', {
          operation: 'set_paragraph',
          expectedSha256: '0'.repeat(64),
          blockIndex: 0,
          newText: '不应落盘',
        }),
      'FILE_CHANGED',
    );
    expect((await readDocxFile('proj_test', 'errors.docx')).blocks[0]).toMatchObject({
      text: '重复词',
    });
  });

  it('拒绝会让正文异常膨胀的批量替换，并保持原文件不变', async () => {
    await editDocxFile('proj_test', 'expansion.docx', {
      operation: 'create',
      blocks: [{ type: 'paragraph', text: 'x'.repeat(100) }],
    });
    const before = await readDocxFile('proj_test', 'expansion.docx');
    const original = fs.readFileSync(path.join(mocks.projectRoot, 'expansion.docx'));

    await expectProjectFileError(
      () =>
        editDocxFile('proj_test', 'expansion.docx', {
          operation: 'replace_text',
          expectedSha256: before.sha256,
          oldText: 'x',
          newText: 'y'.repeat(30_000),
          replaceAll: true,
        }),
      'DOCX_LIMIT',
    );

    expect(fs.readFileSync(path.join(mocks.projectRoot, 'expansion.docx'))).toEqual(original);
  });

  it('预览超宽表格行时严格限制输出并标注省略单元格', async () => {
    await editDocxFile('proj_test', 'wide-table.docx', {
      operation: 'create',
      blocks: [
        {
          type: 'table',
          rows: [Array.from({ length: 100 }, (_, index) => `${index}-${'x'.repeat(300)}`)],
        },
      ],
    });

    const read = await readDocxFile('proj_test', 'wide-table.docx');
    const row = read.blocks[0];
    expect(JSON.stringify(read.blocks).length).toBeLessThanOrEqual(18_000);
    expect(row).toMatchObject({ type: 'table_row', truncated: true });
    if (row.type !== 'table_row') throw new Error('expected table row');
    expect(row.omittedCells).toBeGreaterThan(0);
  });

  it('带数字签名的 DOCX 只允许读取，修改时保留原文件', async () => {
    const filePath = path.join(mocks.projectRoot, 'signed.docx');
    await writeComplexDocx(filePath);
    const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
    zip.file('_xmlsignatures/sig1.xml', '<Signature />');
    fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
    const before = await readDocxFile('proj_test', 'signed.docx');
    const original = fs.readFileSync(filePath);

    await expectProjectFileError(
      () =>
        editDocxFile('proj_test', 'signed.docx', {
          operation: 'set_paragraph',
          expectedSha256: before.sha256,
          blockIndex: 0,
          newText: '不应修改',
        }),
      'SIGNED_DOCX_READ_ONLY',
    );
    expect(fs.readFileSync(filePath)).toEqual(original);
  });

  it('启用 Word 编辑限制的 DOCX 保持只读', async () => {
    const filePath = path.join(mocks.projectRoot, 'protected.docx');
    await writeComplexDocx(filePath);
    const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
    const settingsPart = zip.file('word/settings.xml');
    if (!settingsPart) throw new Error('settings.xml missing');
    const settings = await settingsPart.async('string');
    zip.file(
      'word/settings.xml',
      settings.replace(
        '</w:settings>',
        '<w:documentProtection w:edit="readOnly" w:enforcement="1"/></w:settings>',
      ),
    );
    fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
    const before = await readDocxFile('proj_test', 'protected.docx');
    const original = fs.readFileSync(filePath);

    await expectProjectFileError(
      () =>
        editDocxFile('proj_test', 'protected.docx', {
          operation: 'set_paragraph',
          expectedSha256: before.sha256,
          blockIndex: 0,
          newText: '不应修改',
        }),
      'PROTECTED_DOCX_READ_ONLY',
    );
    expect(fs.readFileSync(filePath)).toEqual(original);
  });

  it('启用 Word 写保护的 DOCX 保持只读', async () => {
    const filePath = path.join(mocks.projectRoot, 'write-protected.docx');
    await writeComplexDocx(filePath);
    const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
    const settingsPart = zip.file('word/settings.xml');
    if (!settingsPart) throw new Error('settings.xml missing');
    const settings = await settingsPart.async('string');
    zip.file(
      'word/settings.xml',
      settings.replace('</w:settings>', '<w:writeProtection/></w:settings>'),
    );
    fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
    const before = await readDocxFile('proj_test', 'write-protected.docx');
    const original = fs.readFileSync(filePath);

    await expectProjectFileError(
      () =>
        editDocxFile('proj_test', 'write-protected.docx', {
          operation: 'set_paragraph',
          expectedSha256: before.sha256,
          blockIndex: 0,
          newText: '不应修改',
        }),
      'PROTECTED_DOCX_READ_ONLY',
    );
    expect(fs.readFileSync(filePath)).toEqual(original);
  });

  it('启用 Word 修订模式的 DOCX 拒绝所有现有改写操作', async () => {
    const filePath = path.join(mocks.projectRoot, 'tracked-revisions.docx');
    await writeComplexDocx(filePath);
    const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
    const settingsPart = zip.file('word/settings.xml');
    if (!settingsPart) throw new Error('settings.xml missing');
    const settings = await settingsPart.async('string');
    zip.file(
      'word/settings.xml',
      settings.replace('</w:settings>', '<w:trackRevisions/></w:settings>'),
    );
    fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
    const before = await readDocxFile('proj_test', 'tracked-revisions.docx');
    const original = fs.readFileSync(filePath);
    const edits: DocxEditInput[] = [
      {
        operation: 'replace_text',
        expectedSha256: before.sha256,
        oldText: '保留段落',
        newText: '不应修改',
      },
      {
        operation: 'set_paragraph',
        expectedSha256: before.sha256,
        blockIndex: 0,
        newText: '不应修改',
      },
      {
        operation: 'set_table_cell',
        expectedSha256: before.sha256,
        tableIndex: 0,
        rowIndex: 1,
        columnIndex: 0,
        newText: '不应修改',
      },
    ];

    for (const edit of edits) {
      await expectProjectFileError(
        () => editDocxFile('proj_test', 'tracked-revisions.docx', edit),
        'TRACKED_CHANGES_DOCX_READ_ONLY',
      );
      expect(fs.readFileSync(filePath)).toEqual(original);
    }
  });

  it('Word 修订模式显式关闭时仍允许改写', async () => {
    for (const value of ['0', 'false', 'off'] as const) {
      const relativePath = `tracked-revisions-${value}.docx`;
      const filePath = path.join(mocks.projectRoot, relativePath);
      await writeComplexDocx(filePath);
      const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
      const settingsPart = zip.file('word/settings.xml');
      if (!settingsPart) throw new Error('settings.xml missing');
      const settings = await settingsPart.async('string');
      zip.file(
        'word/settings.xml',
        settings.replace('</w:settings>', `<w:trackRevisions w:val="${value}"/></w:settings>`),
      );
      fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
      const before = await readDocxFile('proj_test', relativePath);

      await editDocxFile('proj_test', relativePath, {
        operation: 'replace_text',
        expectedSha256: before.sha256,
        oldText: '保留段落',
        newText: `允许修改-${value}`,
      });

      const after = await readDocxFile('proj_test', relativePath);
      expect(after.blocks.some((block) => block.text.includes(`允许修改-${value}`))).toBe(true);
    }
  });

  it('表格单元格读取保留段落边界，精确替换不会跨段命中', async () => {
    const filePath = path.join(mocks.projectRoot, 'multi-paragraph-cell.docx');
    const document = new WordDocument({
      sections: [
        {
          children: [
            new Table({
              rows: [
                new TableRow({
                  children: [
                    new TableCell({
                      children: [
                        new Paragraph({ children: [new TextRun('Hello')] }),
                        new Paragraph({ children: [new TextRun('World')] }),
                      ],
                    }),
                  ],
                }),
              ],
            }),
          ],
        },
      ],
    });
    fs.writeFileSync(filePath, await Packer.toBuffer(document));
    const before = await readDocxFile('proj_test', 'multi-paragraph-cell.docx');
    expect(before.blocks[0]).toMatchObject({ type: 'table_row', cells: ['Hello\nWorld'] });
    const original = fs.readFileSync(filePath);

    await expectProjectFileError(
      () =>
        editDocxFile('proj_test', 'multi-paragraph-cell.docx', {
          operation: 'replace_text',
          expectedSha256: before.sha256,
          oldText: 'oW',
          newText: 'X',
        }),
      'TEXT_NOT_FOUND',
    );
    await expectProjectFileError(
      () =>
        editDocxFile('proj_test', 'multi-paragraph-cell.docx', {
          operation: 'set_table_cell',
          expectedSha256: before.sha256,
          tableIndex: 0,
          rowIndex: 0,
          columnIndex: 0,
          newText: 'X',
        }),
      'UNSUPPORTED_DOCX_TARGET',
    );
    expect(fs.readFileSync(filePath)).toEqual(original);
  });

  it('创建和编辑 DOCX 时拒绝非法 XML 字符且不产生损坏文件', async () => {
    for (const [fileName, text] of [
      ['invalid-control.docx', 'a\u0000b'],
      ['surrogate.docx', 'a\ud800b'],
    ] as const) {
      await expectProjectFileError(
        () =>
          editDocxFile('proj_test', fileName, {
            operation: 'create',
            blocks: [{ type: 'paragraph', text }],
          }),
        'INVALID_DOCX_CONTENT',
      );
      expect(fs.existsSync(path.join(mocks.projectRoot, fileName))).toBe(false);
    }

    await editDocxFile('proj_test', 'valid.docx', {
      operation: 'create',
      blocks: [{ type: 'paragraph', text: '原文' }],
    });
    const before = await readDocxFile('proj_test', 'valid.docx');
    const original = fs.readFileSync(path.join(mocks.projectRoot, 'valid.docx'));
    await expectProjectFileError(
      () =>
        editDocxFile('proj_test', 'valid.docx', {
          operation: 'replace_text',
          expectedSha256: before.sha256,
          oldText: '原文',
          newText: 'a\u0000b',
        }),
      'UNSUPPORTED_DOCX_TEXT',
    );
    expect(fs.readFileSync(path.join(mocks.projectRoot, 'valid.docx'))).toEqual(original);
  });

  it('拒绝改写字段或显式换行等无法可靠映射的 Word 结构', async () => {
    const filePath = path.join(mocks.projectRoot, 'field.docx');
    await writeComplexDocx(filePath);
    const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
    const documentPart = zip.file('word/document.xml');
    if (!documentPart) throw new Error('document.xml missing');
    const source = await documentPart.async('string');
    zip.file(
      'word/document.xml',
      source.replace(
        '</w:p>',
        '<w:fldSimple w:instr="DATE"><w:r><w:t>字段</w:t></w:r></w:fldSimple><w:r><w:br/></w:r></w:p>',
      ),
    );
    fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
    const before = await readDocxFile('proj_test', 'field.docx');
    const original = fs.readFileSync(filePath);

    await expectProjectFileError(
      () =>
        editDocxFile('proj_test', 'field.docx', {
          operation: 'replace_text',
          expectedSha256: before.sha256,
          oldText: '字段',
          newText: '新值',
        }),
      'UNSUPPORTED_DOCX_TARGET',
    );
    expect(fs.readFileSync(filePath)).toEqual(original);
  });

  it('拒绝只有伪正文部件、但缺失 OPC 主文档关系和内容类型的 ZIP', async () => {
    const zip = new JSZip();
    zip.file(
      '[Content_Types].xml',
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    );
    zip.file(
      '_rels/.rels',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>',
    );
    zip.file(
      'word/document.xml',
      `<w:document xmlns:w="${WORD_NS}"><w:body><w:p><w:r><w:t>诱饵</w:t></w:r></w:p></w:body></w:document>`,
    );
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    await expectProjectFileError(() => validateDocxBuffer(buffer), 'CORRUPT_DOCX');
  });

  it('沿 OPC 根关系编辑非标准路径的真实主文档', async () => {
    const filePath = path.join(mocks.projectRoot, 'custom-main.docx');
    await writeComplexDocx(filePath);
    const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
    const contentTypesPart = zip.file('[Content_Types].xml');
    const rootRelationshipsPart = zip.file('_rels/.rels');
    const documentPart = zip.file('word/document.xml');
    const documentRelationshipsPart = zip.file('word/_rels/document.xml.rels');
    if (
      !contentTypesPart ||
      !rootRelationshipsPart ||
      !documentPart ||
      !documentRelationshipsPart
    ) {
      throw new Error('standard DOCX parts missing');
    }
    const contentTypes = (await contentTypesPart.async('string')).replace(
      '/word/document.xml',
      '/custom/main.xml',
    );
    const rootRelationships = (await rootRelationshipsPart.async('string')).replace(
      /Target="\/?word\/document\.xml"/,
      'Target="custom/main.xml"',
    );
    const documentRelationships = (await documentRelationshipsPart.async('string')).replace(
      /Target="(?!\/)([^":]+)"/g,
      'Target="/word/$1"',
    );
    zip.file('[Content_Types].xml', contentTypes);
    zip.file('_rels/.rels', rootRelationships);
    zip.file('custom/main.xml', await documentPart.async('nodebuffer'));
    zip.file('custom/_rels/main.xml.rels', documentRelationships);
    zip.file(
      'word/document.xml',
      `<w:document xmlns:w="${WORD_NS}"><w:body><w:p><w:r><w:t>诱饵正文</w:t></w:r></w:p></w:body></w:document>`,
    );
    zip.remove('word/_rels/document.xml.rels');
    fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));

    const before = await readDocxFile('proj_test', 'custom-main.docx');
    await editDocxFile('proj_test', 'custom-main.docx', {
      operation: 'set_paragraph',
      expectedSha256: before.sha256,
      blockIndex: 0,
      newText: '真实主文档已改写',
    });
    const output = await JSZip.loadAsync(fs.readFileSync(filePath));
    expect(await output.file('word/document.xml')?.async('string')).toContain('诱饵正文');
    expect(await output.file('word/document.xml')?.async('string')).not.toContain(
      '真实主文档已改写',
    );
    expect(await output.file('custom/main.xml')?.async('string')).toContain('真实主文档已改写');
  });

  it('沿主文档关系识别非标准路径的受保护 settings 部件', async () => {
    const filePath = path.join(mocks.projectRoot, 'custom-settings.docx');
    await writeComplexDocx(filePath);
    const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
    const contentTypesPart = zip.file('[Content_Types].xml');
    const documentRelationshipsPart = zip.file('word/_rels/document.xml.rels');
    const settingsPart = zip.file('word/settings.xml');
    if (!contentTypesPart || !documentRelationshipsPart || !settingsPart) {
      throw new Error('settings parts missing');
    }
    const contentTypes = (await contentTypesPart.async('string')).replace(
      '/word/settings.xml',
      '/custom/config.xml',
    );
    const relationships = (await documentRelationshipsPart.async('string')).replace(
      'Target="settings.xml"',
      'Target="/custom/config.xml"',
    );
    const settings = (await settingsPart.async('string')).replace(
      '</w:settings>',
      '<w:writeProtection/></w:settings>',
    );
    zip.file('[Content_Types].xml', contentTypes);
    zip.file('word/_rels/document.xml.rels', relationships);
    zip.file('custom/config.xml', settings);
    fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
    const before = await readDocxFile('proj_test', 'custom-settings.docx');

    await expectProjectFileError(
      () =>
        editDocxFile('proj_test', 'custom-settings.docx', {
          operation: 'set_paragraph',
          expectedSha256: before.sha256,
          blockIndex: 0,
          newText: '不应修改',
        }),
      'PROTECTED_DOCX_READ_ONLY',
    );
  });

  it('在构造 DOM 前拒绝畸形或嵌套过深的正文 XML', async () => {
    const malformedPath = path.join(mocks.projectRoot, 'malformed.docx');
    await writeComplexDocx(malformedPath);
    let zip = await JSZip.loadAsync(fs.readFileSync(malformedPath));
    let part = zip.file('word/document.xml');
    if (!part) throw new Error('document.xml missing');
    zip.file(
      'word/document.xml',
      (await part.async('string')).replace(/<w:p(?=[ >])/, '<w:p broken=value'),
    );
    fs.writeFileSync(malformedPath, await zip.generateAsync({ type: 'nodebuffer' }));
    await expectProjectFileError(() => readDocxFile('proj_test', 'malformed.docx'), 'CORRUPT_DOCX');

    const deepPath = path.join(mocks.projectRoot, 'deep.docx');
    await writeComplexDocx(deepPath);
    zip = await JSZip.loadAsync(fs.readFileSync(deepPath));
    part = zip.file('word/document.xml');
    if (!part) throw new Error('document.xml missing');
    const deepXml = `${'<w:r>'.repeat(130)}<w:t>深层</w:t>${'</w:r>'.repeat(130)}`;
    zip.file(
      'word/document.xml',
      (await part.async('string')).replace('</w:body>', `<w:p>${deepXml}</w:p></w:body>`),
    );
    fs.writeFileSync(deepPath, await zip.generateAsync({ type: 'nodebuffer' }));
    await expectProjectFileError(() => readDocxFile('proj_test', 'deep.docx'), 'DOCX_XML_LIMIT');
  });

  it('拒绝改写内容控件祖先、符号文本和合并单元格', async () => {
    const sdtPath = path.join(mocks.projectRoot, 'cell-sdt.docx');
    await writeComplexDocx(sdtPath);
    await mutateDocumentXml(sdtPath, (document, textElement) => {
      const paragraph = findWordAncestor(textElement, 'p');
      const parent = paragraph.parentNode;
      if (!parent) throw new Error('paragraph parent missing');
      const sdt = document.createElementNS(WORD_NS, 'w:sdt');
      const content = document.createElementNS(WORD_NS, 'w:sdtContent');
      parent.replaceChild(sdt, paragraph);
      sdt.appendChild(content);
      content.appendChild(paragraph);
    });
    const sdtRead = await readDocxFile('proj_test', 'cell-sdt.docx');
    await expectProjectFileError(
      () =>
        editDocxFile('proj_test', 'cell-sdt.docx', {
          operation: 'replace_text',
          expectedSha256: sdtRead.sha256,
          oldText: '生命',
          newText: '体力',
        }),
      'UNSUPPORTED_DOCX_TARGET',
    );

    const symbolPath = path.join(mocks.projectRoot, 'symbol.docx');
    await writeComplexDocx(symbolPath);
    await mutateDocumentXml(symbolPath, (document, textElement) => {
      const run = findWordAncestor(textElement, 'r');
      const symbol = document.createElementNS(WORD_NS, 'w:sym');
      symbol.setAttributeNS(WORD_NS, 'w:font', 'Wingdings');
      symbol.setAttributeNS(WORD_NS, 'w:char', 'F0A7');
      run.appendChild(symbol);
    });
    const symbolRead = await readDocxFile('proj_test', 'symbol.docx');
    await expectProjectFileError(
      () =>
        editDocxFile('proj_test', 'symbol.docx', {
          operation: 'replace_text',
          expectedSha256: symbolRead.sha256,
          oldText: '生命',
          newText: '体力',
        }),
      'UNSUPPORTED_DOCX_TARGET',
    );

    const mergePath = path.join(mocks.projectRoot, 'merged-cell.docx');
    await writeComplexDocx(mergePath);
    await mutateDocumentXml(mergePath, (document, textElement) => {
      const cell = findWordAncestor(textElement, 'tc');
      const properties =
        cell.getElementsByTagNameNS(WORD_NS, 'tcPr').item(0) ||
        document.createElementNS(WORD_NS, 'w:tcPr');
      if (!properties.parentNode) cell.insertBefore(properties, cell.firstChild);
      properties.appendChild(document.createElementNS(WORD_NS, 'w:vMerge'));
    });
    const mergeRead = await readDocxFile('proj_test', 'merged-cell.docx');
    await expectProjectFileError(
      () =>
        editDocxFile('proj_test', 'merged-cell.docx', {
          operation: 'set_table_cell',
          expectedSha256: mergeRead.sha256,
          tableIndex: 0,
          rowIndex: 1,
          columnIndex: 0,
          newText: '体力',
        }),
      'UNSUPPORTED_DOCX_TARGET',
    );

    for (const mergeValue of ['restart', 'continue'] as const) {
      const legacyMergePath = path.join(mocks.projectRoot, `legacy-hmerge-${mergeValue}.docx`);
      await writeComplexDocx(legacyMergePath);
      await mutateDocumentXml(legacyMergePath, (document, textElement) => {
        const cell = findWordAncestor(textElement, 'tc');
        const properties =
          cell.getElementsByTagNameNS(WORD_NS, 'tcPr').item(0) ||
          document.createElementNS(WORD_NS, 'w:tcPr');
        if (!properties.parentNode) cell.insertBefore(properties, cell.firstChild);
        const horizontalMerge = document.createElementNS(WORD_NS, 'w:hMerge');
        horizontalMerge.setAttributeNS(WORD_NS, 'w:val', mergeValue);
        properties.appendChild(horizontalMerge);
      });
      const relativePath = `legacy-hmerge-${mergeValue}.docx`;
      const mergeRead = await readDocxFile('proj_test', relativePath);
      const original = fs.readFileSync(legacyMergePath);

      await expectProjectFileError(
        () =>
          editDocxFile('proj_test', relativePath, {
            operation: 'set_table_cell',
            expectedSha256: mergeRead.sha256,
            tableIndex: 0,
            rowIndex: 1,
            columnIndex: 0,
            newText: '体力',
          }),
        'UNSUPPORTED_DOCX_TARGET',
      );
      expect(fs.readFileSync(legacyMergePath)).toEqual(original);

      await expectProjectFileError(
        () =>
          editDocxFile('proj_test', relativePath, {
            operation: 'replace_text',
            expectedSha256: mergeRead.sha256,
            oldText: '生命',
            newText: '体力',
          }),
        'UNSUPPORTED_DOCX_TARGET',
      );
      expect(fs.readFileSync(legacyMergePath)).toEqual(original);
    }
  });

  it('读取块级内容控件中的正文，但保持内容控件目标只读', async () => {
    const filePath = path.join(mocks.projectRoot, 'block-sdt.docx');
    await writeComplexDocx(filePath);
    await mutateDocumentXml(
      filePath,
      (document, textElement) => {
        const paragraph = findWordAncestor(textElement, 'p');
        const parent = paragraph.parentNode;
        if (!parent) throw new Error('paragraph parent missing');
        const sdt = document.createElementNS(WORD_NS, 'w:sdt');
        const content = document.createElementNS(WORD_NS, 'w:sdtContent');
        parent.replaceChild(sdt, paragraph);
        sdt.appendChild(content);
        content.appendChild(paragraph);
      },
      '跨',
    );

    const read = await readDocxFile('proj_test', 'block-sdt.docx');
    const controlledParagraph = read.blocks.find(
      (block) => block.type === 'paragraph' && block.text === '跨run替换目标',
    );
    expect(controlledParagraph).toBeDefined();
    if (!controlledParagraph) return;
    await expectProjectFileError(
      () =>
        editDocxFile('proj_test', 'block-sdt.docx', {
          operation: 'set_paragraph',
          expectedSha256: read.sha256,
          blockIndex: controlledParagraph.blockIndex,
          newText: '不应修改',
        }),
      'UNSUPPORTED_DOCX_TARGET',
    );
  });

  it('按原始顺序读取内容控件包裹的表格、行和单元格，并保持目标只读', async () => {
    const filePath = path.join(mocks.projectRoot, 'nested-table-sdt.docx');
    await writeComplexDocx(filePath);
    await mutateDocumentXml(filePath, (document, textElement) => {
      const table = findWordAncestor(textElement, 'tbl');
      const targetRow = findWordAncestor(textElement, 'tr');
      const targetCell = findWordAncestor(textElement, 'tc');
      const rows = table.getElementsByTagNameNS(WORD_NS, 'tr');
      const firstRow = rows.item(0);
      if (!firstRow) throw new Error('first table row missing');

      wrapInContentControl(document, table);
      wrapInContentControl(document, firstRow);
      wrapInContentControl(document, targetCell);
      expect(targetRow).not.toBe(firstRow);
    });

    const read = await readDocxFile('proj_test', 'nested-table-sdt.docx');
    expect(read.totalBlocks).toBe(4);
    expect(read.blocks).toEqual([
      { blockIndex: 0, type: 'paragraph', text: '跨run替换目标' },
      { blockIndex: 1, type: 'paragraph', text: '保留段落' },
      {
        blockIndex: 2,
        type: 'table_row',
        tableIndex: 0,
        rowIndex: 0,
        cells: ['键', '值'],
      },
      {
        blockIndex: 3,
        type: 'table_row',
        tableIndex: 0,
        rowIndex: 1,
        cells: ['生命', '100'],
      },
    ]);

    await expectProjectFileError(
      () =>
        editDocxFile('proj_test', 'nested-table-sdt.docx', {
          operation: 'set_table_cell',
          expectedSha256: read.sha256,
          tableIndex: 0,
          rowIndex: 0,
          columnIndex: 1,
          newText: '不应修改',
        }),
      'UNSUPPORTED_DOCX_TARGET',
    );
    await expectProjectFileError(
      () =>
        editDocxFile('proj_test', 'nested-table-sdt.docx', {
          operation: 'replace_text',
          expectedSha256: read.sha256,
          oldText: '生命',
          newText: '体力',
        }),
      'UNSUPPORTED_DOCX_TARGET',
    );
  });

  it('移动修订及其范围标记中的文本保持只读', async () => {
    for (const [name, wrapper] of [
      ['move-to', 'moveTo'],
      ['move-from', 'moveFrom'],
    ] as const) {
      const filePath = path.join(mocks.projectRoot, `${name}.docx`);
      await writeComplexDocx(filePath);
      await mutateDocumentXml(filePath, (document, textElement) => {
        const run = findWordAncestor(textElement, 'r');
        const parent = run.parentNode;
        if (!parent) throw new Error('run parent missing');
        const revision = document.createElementNS(WORD_NS, `w:${wrapper}`);
        parent.replaceChild(revision, run);
        revision.appendChild(run);
      });
      const read = await readDocxFile('proj_test', `${name}.docx`);
      await expectProjectFileError(
        () =>
          editDocxFile('proj_test', `${name}.docx`, {
            operation: 'replace_text',
            expectedSha256: read.sha256,
            oldText: '生命',
            newText: '体力',
          }),
        'UNSUPPORTED_DOCX_TARGET',
      );
    }

    const rangePath = path.join(mocks.projectRoot, 'move-range.docx');
    await writeComplexDocx(rangePath);
    await mutateDocumentXml(rangePath, (document, textElement) => {
      const paragraph = findWordAncestor(textElement, 'p');
      paragraph.insertBefore(
        document.createElementNS(WORD_NS, 'w:moveFromRangeStart'),
        paragraph.firstChild,
      );
      paragraph.appendChild(document.createElementNS(WORD_NS, 'w:moveFromRangeEnd'));
    });
    const rangeRead = await readDocxFile('proj_test', 'move-range.docx');
    await expectProjectFileError(
      () =>
        editDocxFile('proj_test', 'move-range.docx', {
          operation: 'replace_text',
          expectedSha256: rangeRead.sha256,
          oldText: '生命',
          newText: '体力',
        }),
      'UNSUPPORTED_DOCX_TARGET',
    );
  });

  it('Strict Open XML DOCX 返回明确的不支持错误', async () => {
    const filePath = path.join(mocks.projectRoot, 'strict.docx');
    await writeComplexDocx(filePath);
    const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
    const part = zip.file('word/document.xml');
    if (!part) throw new Error('document.xml missing');
    zip.file(
      'word/document.xml',
      (await part.async('string')).replaceAll(
        WORD_NS,
        'http://purl.oclc.org/ooxml/wordprocessingml/main',
      ),
    );
    fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));

    await expectProjectFileError(
      () => readDocxFile('proj_test', 'strict.docx'),
      'UNSUPPORTED_STRICT_DOCX',
    );
  });
});
