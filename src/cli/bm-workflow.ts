import { dirname } from 'node:path';

import {
  isStrictBmPolicy,
  loadOrchestrationPolicy,
  resolveStrictBmRoleAppIds,
} from '../services/orchestration-policy.js';
import { defaultBaseDir } from '../workflows/v3/grill-state.js';
import {
  DEFAULT_BM_FULL_PIPELINE_NAME,
  installBmFullPipelineWorkflow,
} from '../workflows/v3/bm-full-pipeline.js';
import { contextFromEnv } from './saved-workflow.js';

function argValue(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === flag && i + 1 < args.length) return args[i + 1];
    if (token?.startsWith(`${flag}=`)) return token.slice(flag.length + 1);
  }
  return undefined;
}

export async function cmdInstallBmFullWorkflow(args: string[]): Promise<void> {
  const context = contextFromEnv();
  const chatId = context.chatId?.trim();
  if (!chatId) {
    throw new Error('install-bm-full 需要当前 botmux 群/话题上下文，无法解析 chatId。');
  }

  const policy = loadOrchestrationPolicy(chatId);
  if (!isStrictBmPolicy(policy)) {
    throw new Error(
      `当前 chat (${chatId}) 未启用 BM 严格编排策略；请先准备 data/orchestration-policies/${chatId}.json`,
    );
  }
  const roles = resolveStrictBmRoleAppIds(policy);
  if (!roles) {
    throw new Error(
      `当前 chat (${chatId}) 的 BM 策略缺少必要角色映射；需要 orchestrator + product/dev/code_review/test/deploy/doc`,
    );
  }

  const displayName = argValue(args, '--name')?.trim() || DEFAULT_BM_FULL_PIPELINE_NAME;
  const workflowId = argValue(args, '--workflow-id')?.trim() || undefined;
  const dataDir = argValue(args, '--library-dir') ?? dirname(defaultBaseDir());
  const installed = await installBmFullPipelineWorkflow({
    dataDir,
    context,
    roles,
    ...(workflowId ? { workflowId } : {}),
    ...(displayName ? { displayName } : {}),
  });

  const verb = installed.installStatus === 'created'
    ? '已创建'
    : installed.installStatus === 'updated'
      ? '已更新'
      : '已复用';
  console.log(`✅ ${verb} BM 完整流程模板`);
  console.log(`workflowId: ${installed.metadata.workflowId}`);
  console.log(`displayName: ${installed.metadata.displayName}`);
  console.log(`latestRevision: ${installed.metadata.latestRevision}`);
  console.log('');
  console.log('运行示例:');
  console.log(
    `  botmux workflow run ${installed.metadata.workflowId} --param user_request="请填写本次要推进的任务"`,
  );
}
