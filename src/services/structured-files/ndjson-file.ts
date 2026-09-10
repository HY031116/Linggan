import { ProjectFileError, readProjectFileBuffer } from '../../main/services/project-file.js';

/** Validate records, but return original text to preserve numeric precision and formatting. */
export const validateNdjsonBuffer = (buffer: Buffer): string => {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw new ProjectFileError('NDJSON 文件必须使用 UTF-8 编码', 'INVALID_NDJSON');
  }
  let lineNumber = 0;
  for (const line of text.split('\n')) {
    lineNumber++;
    if (!line.trim()) continue;
    try {
      JSON.parse(line);
    } catch {
      throw new ProjectFileError(`NDJSON 第 ${lineNumber} 行不是有效的 JSON`, 'INVALID_NDJSON');
    }
  }
  return text;
};

export const readNdjsonFile = (
  projectId: string,
  relativePath: string,
  offset = 0,
  maxLength = 8000,
) => {
  const { buffer, sha256 } = readProjectFileBuffer(projectId, relativePath);
  const text = validateNdjsonBuffer(buffer);
  const start = Math.min(text.length, Math.max(0, Math.floor(offset)));
  const length = Math.max(1, Math.min(20000, Math.floor(maxLength)));
  const content = text.slice(start, start + length);
  return {
    path: relativePath,
    sha256,
    content,
    offset: start,
    totalLength: text.length,
    nextOffset: start + content.length < text.length ? start + content.length : null,
    startLine: text.slice(0, start).split('\n').length,
  };
};
