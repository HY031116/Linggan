/**
 * 消息图片附件持久化单元测试（message_attachments 表的服务层封装）
 *
 * 覆盖：
 * - addMessageImageAttachments：按图片逐行插入，kind 固定 'image'，base64 不入库（只存路径与元数据）
 * - getMessageAttachmentsByConversation：按消息分组、字段映射正确（media_type→mediaType 等）
 * - 无附件消息不在 Map 中建组
 *
 * db 层 mock：query 按 SQL 返回行，run 记录写入。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  inserted: [] as { sql: string; params: unknown[] }[],
}));

vi.mock('../src/main/db.js', () => ({
  query: vi.fn((_sql: string, _params: unknown[] = []) => mocks.rows),
  queryOne: vi.fn(() => undefined),
  run: vi.fn((sql: string, params: unknown[] = []) => {
    mocks.inserted.push({ sql, params });
  }),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  addMessageImageAttachments,
  getMessageAttachmentsByConversation,
} from '../src/main/services/conversation.js';

beforeEach(() => {
  mocks.rows.length = 0;
  mocks.inserted.length = 0;
});

describe('addMessageImageAttachments — 写入', () => {
  it('每张图片插入一行，只存路径与元数据（无 base64）', () => {
    addMessageImageAttachments('msg_1', 'conv_1', 'proj_1', [
      { path: 'assets/a.png', mediaType: 'image/png', sizeBytes: 100 },
      { path: 'assets/b.jpg', mediaType: 'image/jpeg', sizeBytes: 200 },
    ]);
    expect(mocks.inserted).toHaveLength(2);
    for (const { sql, params } of mocks.inserted) {
      expect(sql).toContain('INSERT INTO message_attachments');
      expect(sql).not.toMatch(/base64/i);
      // id, message_id, conversation_id, project_id, path, media_type, size_bytes
      expect(params).toHaveLength(7);
      expect(params[1]).toBe('msg_1');
      expect(params[2]).toBe('conv_1');
      expect(params[3]).toBe('proj_1');
    }
    expect(mocks.inserted[0].params[4]).toBe('assets/a.png');
    expect(mocks.inserted[0].params[5]).toBe('image/png');
    expect(mocks.inserted[0].params[6]).toBe(100);
    expect(mocks.inserted[1].params[4]).toBe('assets/b.jpg');
    // 附件主键带 att_ 前缀（generateId 规范）
    expect(String(mocks.inserted[0].params[0])).toMatch(/^att_[0-9a-f]{16}$/);
  });

  it('projectId 为 null 时允许（跨项目会话之外的全局场景兜底）', () => {
    addMessageImageAttachments('msg_1', 'conv_1', null, [
      { path: 'assets/a.png', mediaType: 'image/png', sizeBytes: 1 },
    ]);
    expect(mocks.inserted[0].params[3]).toBeNull();
  });
});

describe('getMessageAttachmentsByConversation — 读取分组', () => {
  it('按 message_id 分组并正确映射字段', () => {
    mocks.rows = [
      {
        id: 'att_1',
        message_id: 'msg_1',
        conversation_id: 'conv_1',
        project_id: 'proj_1',
        kind: 'image',
        path: 'assets/a.png',
        media_type: 'image/png',
        size_bytes: 100,
        created_at: '2026-09-18T00:00:00.000Z',
      },
      {
        id: 'att_2',
        message_id: 'msg_1',
        conversation_id: 'conv_1',
        project_id: 'proj_1',
        kind: 'image',
        path: 'assets/b.webp',
        media_type: 'image/webp',
        size_bytes: 300,
        created_at: '2026-09-18T00:00:01.000Z',
      },
      {
        id: 'att_3',
        message_id: 'msg_2',
        conversation_id: 'conv_1',
        project_id: 'proj_1',
        kind: 'image',
        path: 'assets/c.jpg',
        media_type: 'image/jpeg',
        size_bytes: 200,
        created_at: '2026-09-18T00:00:02.000Z',
      },
    ];
    const map = getMessageAttachmentsByConversation('conv_1');
    expect(map.size).toBe(2);
    const first = map.get('msg_1')!;
    expect(first).toHaveLength(2);
    expect(first[0]).toMatchObject({
      id: 'att_1',
      kind: 'image',
      path: 'assets/a.png',
      mediaType: 'image/png',
      sizeBytes: 100,
      createdAt: '2026-09-18T00:00:00.000Z',
    });
    expect(first[1].mediaType).toBe('image/webp');
    expect(map.get('msg_2')![0].path).toBe('assets/c.jpg');
  });

  it('无附件行时返回空 Map', () => {
    mocks.rows = [];
    expect(getMessageAttachmentsByConversation('conv_1').size).toBe(0);
  });
});
