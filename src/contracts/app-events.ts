import type { TeamUpdateEvent } from '../agents/team/session.js';
import type { KeySettingCandidate } from './key-settings.js';

export interface AppEventMap {
  'chat:team-update': TeamUpdateEvent;
  'chat:ask-user': {
    projectId: string | null;
    conversationId?: string;
    requestId?: string;
    questionId: string;
    question: string;
    options: string[];
  };
  'design-task:changed': {
    action: 'create' | 'confirm' | 'advance' | 'resume';
    taskId: string;
  };
  'design-question:changed': { action: 'create'; questionId: string };
  'key-settings:extracted': {
    docId: string;
    projectId: string;
    candidateCount: number;
    candidates: KeySettingCandidate[];
  };
}

export type AppEventChannel = keyof AppEventMap;
