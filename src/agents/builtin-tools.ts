import {
  registerSearchDocsTool,
  registerGetDocumentTool,
  registerListDocumentsTool,
  registerGetCurrentProjectTool,
} from './builtin-tools/doc-read.js';
import {
  registerCreateDocumentTool,
  registerEditDocumentTool,
  registerUpdateDocumentTool,
  registerUpdateProjectTool,
} from './builtin-tools/doc-write.js';
import { registerUseSkillTool } from './builtin-tools/skill-tool.js';
import {
  registerCheckConsistencyTool,
  registerCheckTerminologyTool,
} from './builtin-tools/consistency.js';
import { registerBreakdownGameTool } from './builtin-tools/breakdown.js';
import { registerAnalyzeCoverageTool } from './builtin-tools/coverage.js';
import { registerRecallMemoryTool, registerSaveMemoryTool } from './builtin-tools/memory-tools.js';
import { registerWebSearchTool, registerFetchUrlTool } from './builtin-tools/web-tools.js';
import { registerGenerateImageTool } from './builtin-tools/image-tools.js';
import { registerAgentTeamTools } from './builtin-tools/agent-team.js';
import { registerAskUserTool } from './builtin-tools/ask-user.js';
import { registerProjectFileTools } from './builtin-tools/project-files.js';
import { registerDeleteDocumentTool } from './builtin-tools/doc-delete.js';
import { registerVisionTools } from './builtin-tools/vision-tools.js';
import { registerDesignTaskTools } from './builtin-tools/design-task-tools.js';
import { registerContextTools } from './builtin-tools/context-tools.js';
import { logger } from '../utils/logger.js';

/**
 * 内置工具门面：按工具域拆分后的统一注册入口。
 * 各工具的实现见 ./builtin-tools/ 目录；READ_ONLY_TOOLS / WRITE_TOOLS 分组在 tools.ts。
 */
export const registerBuiltinTools = (): void => {
  registerContextTools();
  registerSearchDocsTool();
  registerGetDocumentTool();
  registerListDocumentsTool();
  registerGetCurrentProjectTool();
  registerCreateDocumentTool();
  registerEditDocumentTool();
  registerUpdateDocumentTool();
  registerUpdateProjectTool();
  registerUseSkillTool();
  registerCheckConsistencyTool();
  registerCheckTerminologyTool();
  registerAnalyzeCoverageTool();
  registerBreakdownGameTool();
  registerRecallMemoryTool();
  registerSaveMemoryTool();
  registerWebSearchTool();
  registerFetchUrlTool();
  registerGenerateImageTool();
  registerAgentTeamTools();
  registerAskUserTool();
  registerProjectFileTools();
  registerDeleteDocumentTool();
  registerVisionTools();
  registerDesignTaskTools();

  logger.info('内置工具已注册');
};

export default {
  registerBuiltinTools,
};
