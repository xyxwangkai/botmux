import type { TriggerRequest } from '../../services/trigger-types.js';
import { coerceWorkflowParamsFromStrings, validateWorkflowParamSchema } from '../shared/params.js';
import type { SavedWorkflowWriteResult } from './library-store.js';

const BM_FULL_PIPELINE_NODE_IDS = [
  'orchestrator_intake',
  'product_analysis',
  'orchestrator_route_dev',
  'development',
  'orchestrator_route_cr',
  'code_review',
  'orchestrator_route_test',
  'testing',
  'orchestrator_route_deploy',
  'deployment',
  'orchestrator_route_doc',
  'documentation',
  'orchestrator_closeout',
] as const;

export function isBmFullPipelineSavedWorkflow(workflow: SavedWorkflowWriteResult): boolean {
  const payload = workflow.revision.payload;
  const nodeIds = payload.dagTemplate.nodes.map((node) => node.id);
  return payload.specTemplate.title === 'BM完整研发流程（代码审核人审）'
    && nodeIds.length === BM_FULL_PIPELINE_NODE_IDS.length
    && nodeIds.every((id, index) => id === BM_FULL_PIPELINE_NODE_IDS[index])
    && payload.inputs.user_request?.type === 'string'
    && payload.inputs.user_request?.required === true;
}

function buildBmChatOrchestrationInstruction(input: {
  workflowId: string;
  displayName: string;
  userRequest: string;
}): string {
  return [
    `你是 BM调度者。本次通过 Saved Workflow「${input.displayName}」（${input.workflowId}）触发严格 BM 编排。`,
    '',
    '从现在开始，必须改用“群内显式编排”执行，不要使用 workflow-v3 / goal DAG / 后台自动接力来推进后续阶段。',
    '',
    '执行纪律：',
    '1. 立刻在当前主编排话题同步：已切换到群内显式编排模式，并给出阶段计划/任务板。',
    '2. 必须遵守单中枢、单专家、单向回流：一次只派当前这一位专家；所有结果先回到你，再决定下一跳。',
    '3. 派单一律使用 botmux dispatch，并且每个专家单独一个子话题；不要把多个专家放进同一子话题。',
    '4. 每个专家 brief 必须明确要求：完成后用 botmux report 回主编排话题；不要直接联系下游专家。',
    '5. 你只负责编排，不直接做产品分析、PRD 解析、需求澄清、FAQ/流程示意内容编写；这些都必须交给 BM产品专家。',
    '6. 先判断是否需要产品阶段；若命中任一条件，第一跳必须直接派 BM产品专家：需求边界/验收标准还不清、用户明确要 PRD/需求分析、消息里附了需求文档/PRD/流程稿/FAQ 草稿、或需要把材料整理成可研发执行的产品文档。',
    '7. 即使用户已经给了需求文档，也只把它当输入材料；详细解析、结构化拆解、补充遗漏、产出《XX需求设计文档》《XX原型设计文档》都由 BM产品专家 负责，不由你代做。',
    '8. 只有在 BM产品专家 完成并通过 botmux report 回传文档链接/摘要后，你才能判断是否进入 BM研发专家；在此之前不要直接派研发。',
    '9. 从本轮开始，阶段产物默认落飞书文档：优先使用 bytedcli feishu docs create-doc / update-doc 创建或更新文档，并在 botmux report 中回传文档链接、doc token、更新章节和产出摘要。',
    '10. 文档协作规则：后续专家以飞书文档作为主要输入，不靠群里长消息传递全文；由你在派单时显式附上上游文档链接/标识，并说明本阶段需要读取/补充哪些章节。',
    '11. 群里必须留下可见痕迹：阶段计划、每次派单、每次收敛、下一跳决策，以及对应飞书文档链接/命名。',
    '12. 若需追问已派出的专家，只能 botmux dispatch --into <子话题root> 发进它自己的子话题。',
    '13. 代码审核结束后，不要直接派测试；先在主话题显式请求人工确认，收到确认后再继续测试阶段。',
    '14. 本轮文档命名与职责默认如下：BM产品专家 生成《XX需求设计文档》《XX原型设计文档》；BM研发专家 生成《XX技术设计文档》并交付源码工程；BM测试专家 生成《XX测试文档》；BM文档大师 负责最终汇总/归档文档。',
    '',
    `当前用户请求：${input.userRequest}`,
    '',
    '请现在就开始执行主编排：先发任务板，先声明文档协作规则和首批文档清单，然后只派第一位专家。',
  ].join('\n');
}

export function buildBmChatOrchestrationTriggerRequest(input: {
  workflow: SavedWorkflowWriteResult;
  rawParams: Record<string, string>;
  larkAppId: string;
  chatId: string;
  rootMessageId: string;
  messageId: string;
}): TriggerRequest | null {
  if (!isBmFullPipelineSavedWorkflow(input.workflow)) return null;

  validateWorkflowParamSchema({ params: input.workflow.revision.payload.inputs });
  const resolvedParams = coerceWorkflowParamsFromStrings(
    { params: input.workflow.revision.payload.inputs },
    input.rawParams,
  );
  const userRequest = typeof resolvedParams.user_request === 'string'
    ? resolvedParams.user_request.trim()
    : '';
  if (!userRequest) {
    throw new Error('BM 完整流程需要非空的 user_request 参数。');
  }

  return {
    source: {
      type: 'workflow',
      connectorId: 'saved-workflow-bm-chat',
      requestId: input.messageId,
    },
    target: {
      kind: 'turn',
      chatId: input.chatId,
      rootMessageId: input.rootMessageId,
      botId: input.larkAppId,
    },
    envelope: {
      format: 'botmux.saved_workflow.bm_chat/v1',
      sourceName: input.workflow.metadata.displayName,
      trusted: false,
      payload: {
        workflowId: input.workflow.metadata.workflowId,
        revisionId: input.workflow.revision.revisionId,
        mode: 'bm_chat_dispatch',
        userRequest,
      },
    },
    instruction: buildBmChatOrchestrationInstruction({
      workflowId: input.workflow.metadata.workflowId,
      displayName: input.workflow.metadata.displayName,
      userRequest,
    }),
    presentation: { topicMessage: null },
  };
}
