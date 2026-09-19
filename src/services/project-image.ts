import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getProjectById, getEffectiveProjectRoot } from '../main/services/project.js';
import { generateId } from '../main/services/id.js';

export class ProjectImageError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'ProjectImageError';
  }
}

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_MESSAGE_IMAGES = 4;
export const MAX_LISTED_IMAGES = 200;

const IMAGE_EXTENSIONS = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
} as const;

export type ImageExtension = keyof typeof IMAGE_EXTENSIONS;
export type ImageMediaType = (typeof IMAGE_EXTENSIONS)[ImageExtension];

export interface ProjectImageRef {
  path: string;
  mediaType: ImageMediaType;
  sizeBytes: number;
}

export interface ProjectImageInfo extends ProjectImageRef {
  name: string;
  modifiedAt: string;
}

interface ResolvedProjectImage extends ProjectImageRef {
  absolutePath: string;
}

const isImageExtension = (ext: string): ext is ImageExtension =>
  Object.prototype.hasOwnProperty.call(IMAGE_EXTENSIONS, ext.toLowerCase());

const assertNoSymlink = (target: string): void => {
  if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) {
    throw new ProjectImageError('图片不能是符号链接或目录联接', 'SYMLINK_REJECTED');
  }
};

export const getProjectImagesRoot = (projectId: string): string => {
  const project = getProjectById(projectId);
  if (!project) throw new ProjectImageError('项目不存在', 'PROJECT_NOT_FOUND');
  const root = path.resolve(getEffectiveProjectRoot(project));
  if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
  if (!fs.statSync(root).isDirectory()) {
    throw new ProjectImageError('项目根目录不可用', 'PROJECT_ROOT_UNAVAILABLE');
  }
  assertNoSymlink(root);
  return root;
};

export const normalizeProjectImagePath = (input: string): string => {
  const trimmed = input.trim().replace(/\\/g, '/');
  if (!trimmed) throw new ProjectImageError('图片路径不能为空', 'INVALID_PATH');
  if (trimmed.includes('\0') || path.isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed)) {
    throw new ProjectImageError('只允许使用 assets 目录中的相对路径', 'ABSOLUTE_PATH_REJECTED');
  }
  const segments = trimmed.split('/');
  if (segments.length !== 2 || segments[0] !== 'assets' || !segments[1]) {
    throw new ProjectImageError('图片必须位于项目 assets 根目录', 'INVALID_IMAGE_PATH');
  }
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw new ProjectImageError('图片路径不能包含 . 或 ..', 'PATH_TRAVERSAL_REJECTED');
  }
  // 控制字符不用正则字面量范围（no-control-regex），改为码点判断。
  const hasInvalidChar =
    /[<>:"|?*]/.test(segments[1]) || Array.from(segments[1]).some((ch) => ch.charCodeAt(0) <= 0x1f);
  if (hasInvalidChar || segments[1].startsWith('~$')) {
    throw new ProjectImageError('图片文件名包含不支持的字符', 'INVALID_PATH');
  }
  return segments.join('/');
};

const detectMediaType = (buffer: Buffer, ext: ImageExtension): ImageMediaType => {
  if (buffer.length < 12) {
    throw new ProjectImageError('图片文件过小或已损坏', 'INVALID_IMAGE');
  }
  const isPng =
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isWebp =
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer.toString('ascii', 8, 12) === 'WEBP';

  if (ext === '.png' && isPng) return 'image/png';
  if ((ext === '.jpg' || ext === '.jpeg') && isJpeg) return 'image/jpeg';
  if (ext === '.webp' && isWebp) return 'image/webp';
  throw new ProjectImageError('文件内容与图片扩展名不匹配', 'INVALID_IMAGE');
};

export const resolveProjectImage = (
  projectId: string,
  relativePath: string,
): ResolvedProjectImage => {
  const normalized = normalizeProjectImagePath(relativePath);
  const ext = path.extname(normalized).toLowerCase();
  if (!isImageExtension(ext)) {
    throw new ProjectImageError('仅支持 PNG、JPEG 或 WebP 图片', 'UNSUPPORTED_IMAGE_TYPE');
  }
  const root = getProjectImagesRoot(projectId);
  const absolutePath = path.resolve(root, normalized);
  const relative = path.relative(root, absolutePath).replace(/\\/g, '/');
  if (relative !== normalized) {
    throw new ProjectImageError('图片路径越界', 'PATH_TRAVERSAL_REJECTED');
  }
  assertNoSymlink(absolutePath);
  if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) {
    throw new ProjectImageError('图片不存在', 'IMAGE_NOT_FOUND');
  }
  const stat = fs.statSync(absolutePath);
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new ProjectImageError('图片超过 10 MiB 上限', 'IMAGE_TOO_LARGE');
  }
  const buffer = fs.readFileSync(absolutePath);
  const mediaType = detectMediaType(buffer, ext);
  return { absolutePath, path: normalized, mediaType, sizeBytes: stat.size };
};

export const readProjectImageBuffer = (
  projectId: string,
  relativePath: string,
): { buffer: Buffer } & ProjectImageRef => {
  const resolved = resolveProjectImage(projectId, relativePath);
  return {
    buffer: fs.readFileSync(resolved.absolutePath),
    path: resolved.path,
    mediaType: resolved.mediaType,
    sizeBytes: resolved.sizeBytes,
  };
};

export const readProjectImageDataUrl = (projectId: string, relativePath: string): string => {
  const image = readProjectImageBuffer(projectId, relativePath);
  return `data:${image.mediaType};base64,${image.buffer.toString('base64')}`;
};

export const listProjectImages = (projectId: string): ProjectImageInfo[] => {
  const root = getProjectImagesRoot(projectId);
  const assetsDir = path.join(root, 'assets');
  if (!fs.existsSync(assetsDir)) return [];
  if (fs.lstatSync(assetsDir).isSymbolicLink()) {
    throw new ProjectImageError('assets 目录不能是符号链接', 'SYMLINK_REJECTED');
  }
  return fs
    .readdirSync(assetsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const ext = path.extname(entry.name).toLowerCase();
      return { entry, ext };
    })
    .filter(({ ext }) => isImageExtension(ext))
    .map(({ entry, ext }) => {
      const absolutePath = path.join(assetsDir, entry.name);
      const stat = fs.statSync(absolutePath);
      return {
        path: `assets/${entry.name}`,
        name: entry.name,
        mediaType: IMAGE_EXTENSIONS[ext as ImageExtension],
        sizeBytes: stat.size,
        modifiedAt: stat.mtime.toISOString(),
      };
    })
    .filter((image) => image.sizeBytes <= MAX_IMAGE_BYTES)
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
    .slice(0, MAX_LISTED_IMAGES);
};

const parseImageDataUrl = (dataUrl: string): { mediaType: ImageMediaType; buffer: Buffer } => {
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(dataUrl.trim());
  if (!match) {
    throw new ProjectImageError(
      '图片必须是 PNG、JPEG 或 WebP 的 Base64 Data URL',
      'INVALID_IMAGE_DATA',
    );
  }
  const mediaType = `image/${match[1]}` as ImageMediaType;
  const buffer = Buffer.from(match[2].replace(/\s/g, ''), 'base64');
  if (!buffer || buffer.length === 0) {
    throw new ProjectImageError('图片内容为空', 'INVALID_IMAGE_DATA');
  }
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new ProjectImageError('图片超过 10 MiB 上限', 'IMAGE_TOO_LARGE');
  }
  const extByType: Record<ImageMediaType, ImageExtension> = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
  };
  detectMediaType(buffer, extByType[mediaType]);
  return { mediaType, buffer };
};

export const saveProjectImageDataUrl = (projectId: string, dataUrl: string): ProjectImageRef => {
  const { mediaType, buffer } = parseImageDataUrl(dataUrl);
  const root = getProjectImagesRoot(projectId);
  const assetsDir = path.join(root, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });
  if (fs.lstatSync(assetsDir).isSymbolicLink()) {
    throw new ProjectImageError('assets 目录不能是符号链接', 'SYMLINK_REJECTED');
  }
  const ext = mediaType === 'image/png' ? '.png' : mediaType === 'image/webp' ? '.webp' : '.jpg';
  const safeId = generateId('img').replace(/^img_/, '');
  const fileName = `chat_${crypto.createHash('sha256').update(safeId).digest('hex').slice(0, 16)}${ext}`;
  const absolutePath = path.join(assetsDir, fileName);
  const tempPath = `${absolutePath}.tmp`;
  try {
    fs.writeFileSync(tempPath, buffer, { flag: 'wx' });
    fs.renameSync(tempPath, absolutePath);
  } catch (error) {
    if (fs.existsSync(tempPath)) fs.rmSync(tempPath, { force: true });
    throw error;
  }
  return { path: `assets/${fileName}`, mediaType, sizeBytes: buffer.length };
};

export const createImageRefs = (projectId: string, paths: string[]): ProjectImageRef[] => {
  const normalized = Array.from(new Set(paths.map(normalizeProjectImagePath)));
  if (normalized.length > MAX_MESSAGE_IMAGES) {
    throw new ProjectImageError(`单条消息最多添加 ${MAX_MESSAGE_IMAGES} 张图片`, 'TOO_MANY_IMAGES');
  }
  return normalized.map((item) => {
    const image = resolveProjectImage(projectId, item);
    return { path: image.path, mediaType: image.mediaType, sizeBytes: image.sizeBytes };
  });
};

export const withActiveImageData = (projectId: string, images: ProjectImageRef[]) =>
  images.map((image) => ({
    ...image,
    active: true,
    dataUrl: readProjectImageDataUrl(projectId, image.path),
  }));
