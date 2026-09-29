import { z } from 'zod';

/** Request identity fields are part of the wire contract used to reject stale stream events. */
export const chatStreamRequestSchema = z
  .object({
    message: z.string().max(20000),
    projectId: z.string().nullable().optional(),
    conversationId: z.string().nullable().optional(),
    documentId: z.string().nullable().optional(),
    requestId: z.string().min(1).max(200),
    imagePaths: z.array(z.string().min(1).max(500)).max(4).optional(),
  })
  .refine((data) => data.message.trim().length > 0 || (data.imagePaths?.length ?? 0) > 0, {
    message: '消息内容和图片不能同时为空',
    path: ['message'],
  });

export type ChatStreamRequest = z.infer<typeof chatStreamRequestSchema>;

export interface ChatRequestIdentity {
  projectId: string | null;
  conversationId: string | null;
  requestId: string;
}

export interface ChatStreamTokenEvent {
  content: string;
  projectId: string | null;
  conversationId: string | null;
  requestId: string;
}

export interface ChatStreamDoneEvent extends ChatRequestIdentity {
  type: 'text' | 'gdd_generated' | 'doc_created' | 'doc_updated';
  content?: string;
  createdDocId?: string;
  createdDocIds?: string[];
  updatedDocIds?: string[];
  tokenUsage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    contextWindow: number;
    estimated: boolean;
  };
}

export interface ChatStreamErrorEvent extends ChatRequestIdentity {
  error: string;
  code?: string;
}
