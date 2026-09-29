import { describe, expect, it } from 'vitest';
import {
  documentCreateRequestSchema,
  documentGetRequestSchema,
  documentListRequestSchema,
  documentUpdateRequestSchema,
} from '../src/contracts/document.js';
import { chatStreamRequestSchema } from '../src/contracts/chat.js';

describe('shared IPC contracts', () => {
  it('keeps document CRUD request shapes and existing optional fields', () => {
    expect(documentListRequestSchema.parse({ projectId: 'p1' })).toEqual({ projectId: 'p1' });
    expect(documentGetRequestSchema.parse({ id: 'd1' })).toEqual({ id: 'd1' });
    expect(
      documentCreateRequestSchema.parse({
        projectId: 'p1',
        title: 'Title',
        content: 'Body',
        templateId: 'standard',
      }),
    ).toEqual({ projectId: 'p1', title: 'Title', content: 'Body', templateId: 'standard' });
    expect(documentUpdateRequestSchema.parse({ id: 'd1', title: 'Renamed' })).toEqual({
      id: 'd1',
      title: 'Renamed',
    });
  });

  it('preserves chat request identity and image attachment limits', () => {
    const request = {
      message: 'Review these images',
      projectId: null,
      conversationId: 'c1',
      documentId: null,
      requestId: 'r1',
      imagePaths: ['assets/a.png'],
    };
    expect(chatStreamRequestSchema.parse(request)).toEqual(request);
    expect(chatStreamRequestSchema.safeParse({ ...request, requestId: '' }).success).toBe(false);
    expect(
      chatStreamRequestSchema.safeParse({ ...request, imagePaths: Array(5).fill('a.png') }).success,
    ).toBe(false);
    expect(
      chatStreamRequestSchema.safeParse({ ...request, message: '', imagePaths: [] }).success,
    ).toBe(false);
  });
});
