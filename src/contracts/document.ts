import { z } from 'zod';

/** Public document IPC requests. These schemas are both the runtime validator and the type source. */
export const documentListRequestSchema = z.object({ projectId: z.string().min(1) });
export const documentGetRequestSchema = z.object({ id: z.string().min(1) });
export const documentCreateRequestSchema = z.object({
  projectId: z.string().min(1),
  title: z.string().min(1),
  content: z.string().optional(),
  templateId: z.string().optional(),
});
export const documentUpdateRequestSchema = z.object({
  id: z.string().min(1),
  title: z.string().optional(),
  content: z.string().optional(),
});

export type DocumentListRequest = z.infer<typeof documentListRequestSchema>;
export type DocumentGetRequest = z.infer<typeof documentGetRequestSchema>;
export type DocumentCreateRequest = z.infer<typeof documentCreateRequestSchema>;
export type DocumentUpdateRequest = z.infer<typeof documentUpdateRequestSchema>;

export interface DocumentRecord {
  id: string;
  project_id: string;
  title: string;
  template_id: string;
  file_path: string;
  created_at: string;
  updated_at: string;
  word_count: number;
}

export type DocumentWithContent = DocumentRecord & { content: string };
