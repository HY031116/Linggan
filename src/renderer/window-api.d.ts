import type {
  ChatStreamDoneEvent,
  ChatStreamErrorEvent,
  ChatStreamTokenEvent,
} from '../contracts/chat.js';
import type { DocumentRecord, DocumentWithContent } from '../contracts/document.js';
import type { IpcResult } from '../contracts/ipc.js';

declare global {
  interface Window {
    api: {
      document: {
        list(projectId: string): Promise<IpcResult<DocumentRecord[]>>;
        get(id: string): Promise<IpcResult<DocumentWithContent>>;
        create(
          projectId: string,
          title: string,
          content: string,
          templateId?: string,
        ): Promise<IpcResult<DocumentWithContent>>;
        update(
          id: string,
          title?: string,
          content?: string,
        ): Promise<IpcResult<DocumentWithContent>>;
        onCreated(callback: (data: DocumentWithContent) => void): () => void;
        onUpdated(callback: (data: DocumentWithContent) => void): () => void;
      };
      chat: {
        stream(
          message: string,
          projectId?: string | null,
          conversationId?: string | null,
          documentId?: string | null,
          requestId?: string,
          imagePaths?: string[],
        ): Promise<IpcResult<ChatStreamDoneEvent>>;
        onStreamToken(callback: (data: ChatStreamTokenEvent) => void): () => void;
        onStreamDone(callback: (data: ChatStreamDoneEvent) => void): () => void;
        onStreamError(callback: (data: ChatStreamErrorEvent) => void): () => void;
      };
      [domain: string]: unknown;
    };
  }
}

export {};
