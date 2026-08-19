import { createHash } from 'node:crypto';

import type { StrictBmRoleAppIds } from '../../services/orchestration-policy.js';
import type { SavedWorkflowActorContext } from './library-service.js';
import {
  appendSavedWorkflowRevision,
  createSavedWorkflow,
  loadCurrentSavedWorkflow,
  SavedWorkflowConflictError,
  type SavedWorkflowWriteResult,
} from './library-store.js';
import {
  canonicalJsonStringify,
  computeSavedWorkflowGateDigest,
  computeSavedWorkflowSideEffects,
  validateDagTemplate,
  validateSavedWorkflowRevisionDraft,
  validateSpecTemplate,
  type SavedWorkflowRevisionDraft,
} from './library-schema.js';

export const BM_FULL_PIPELINE_TEMPLATE_VERSION = 'v1' as const;
export const DEFAULT_BM_FULL_PIPELINE_NAME = 'BM完整研发流程（代码审核人审）';

export interface InstallBmFullPipelineWorkflowInput {
  dataDir: string;
  context: SavedWorkflowActorContext;
  roles: StrictBmRoleAppIds;
  workflowId?: string;
  displayName?: string;
  now?: Date;
}

export interface InstallBmFullPipelineWorkflowResult extends SavedWorkflowWriteResult {
  installStatus: 'created' | 'updated' | 'unchanged';
}

function normalizeChatScope(context: SavedWorkflowActorContext): { kind: 'chat'; chatId: string } {
  const chatId = context.chatId?.trim();
  if (!chatId) {
    throw new Error('BM 完整流程模板需要当前 chat 上下文，缺少 chatId。');
  }
  return { kind: 'chat', chatId };
}

export function bmFullPipelineWorkflowId(context: SavedWorkflowActorContext): string {
  const chatId = normalizeChatScope(context).chatId;
  const digest = createHash('sha256')
    .update([
      'bm-full-pipeline',
      BM_FULL_PIPELINE_TEMPLATE_VERSION,
      context.actor.larkAppId,
      context.actor.openId,
      chatId,
    ].join('\0'))
    .digest('hex')
    .slice(0, 32);
  return `wf_${digest}`;
}

function revisionComparableDraft(revision: SavedWorkflowRevisionDraft): Omit<SavedWorkflowRevisionDraft, 'sourceRunId'> {
  return {
    inputs: revision.inputs,
    contextRefs: revision.contextRefs,
    specTemplate: revision.specTemplate,
    specStatus: revision.specStatus,
    dagTemplate: revision.dagTemplate,
    safety: revision.safety,
  };
}

export function buildBmFullPipelineRevision(roles: StrictBmRoleAppIds): SavedWorkflowRevisionDraft {
  const dagTemplate = validateDagTemplate({
    nodes: [
      {
        id: 'orchestrator_intake',
        type: 'goal',
        bot: roles.orchestrator,
        depends: [],
        inputs: [],
        goal: '你是 BM调度者。接收用户请求 `${params.user_request}` 后，先判断是否需要产品阶段；'
          + '凡需求边界未清、验收标准未定、用户要求 PRD/需求分析，或输入里带有需求文档/PRD/流程稿/FAQ 草稿时，必须把第一跳交给 BM产品专家；'
          + '你只拆阶段计划、定义任务板和文档协作方案，不直接做产品分析、PRD 解析或需求澄清；'
          + '输出只包含整体任务板与给 BM产品专家 的任务包，不做产品/研发/测试/部署/文档的具体执行。',
      },
      {
        id: 'product_analysis',
        type: 'goal',
        bot: roles.product,
        depends: ['orchestrator_intake'],
        inputs: [{ from: 'orchestrator_intake' }],
        goal: '你是 BM产品专家。基于 BM调度者 的任务包做需求澄清、边界定义、验收标准、风险梳理和优先级判断，'
          + '若上游已附需求文档、PRD、流程稿或 FAQ 草稿，必须先做详细解析并补齐结构化结论，'
          + '并把核心产出落到飞书文档，至少生成“XX需求设计文档”和“XX原型设计文档”；'
          + '回传时必须带上文档链接/标识、章节摘要和给下游可直接消费的输入，不写代码。',
      },
      {
        id: 'orchestrator_route_dev',
        type: 'goal',
        bot: roles.orchestrator,
        depends: ['orchestrator_intake', 'product_analysis'],
        inputs: [
          { from: 'orchestrator_intake' },
          { from: 'product_analysis' },
        ],
        goal: '你是 BM调度者。收敛产品阶段结论和飞书文档链接，形成给 BM研发专家 的研发任务包：包含目标、边界、实现要点、约束、验收标准、风险、优先级和必须阅读/更新的文档；'
          + '若这是测试失败后的返修轮次，还要显式整理测试问题、回归范围、复现线索和需优先修复的 blocker，再派给 BM研发专家；'
          + '保持单中枢编排，不直接实现代码。',
      },
      {
        id: 'development',
        type: 'goal',
        bot: roles.dev,
        depends: ['product_analysis', 'orchestrator_route_dev'],
        inputs: [
          { from: 'product_analysis' },
          { from: 'orchestrator_route_dev' },
        ],
        goal: '你是 BM研发专家。基于上游任务包与飞书文档完成实现、修复或改造，并生成/更新“XX技术设计文档”；'
          + '若这是测试失败后的返修轮次，需要显式对应测试问题逐项说明修复方案和未修复项；'
          + '回传时给出源码工程位置、关键改动说明、验证记录、剩余风险、技术文档链接/更新章节和建议下一步；'
          + '输出要能被 BM调度者 直接转交给代码审核。',
      },
      {
        id: 'orchestrator_route_cr',
        type: 'goal',
        bot: roles.orchestrator,
        depends: ['development', 'orchestrator_route_dev'],
        inputs: [
          { from: 'development' },
          { from: 'orchestrator_route_dev' },
        ],
        goal: '你是 BM调度者。把研发结果、源码位置和技术设计文档整理成给 BM代码审核 的审查包，明确审查重点、已知风险、验收标准和希望重点检查的事项；'
          + '只做收敛与派单准备，不给出最终审查结论。',
      },
      {
        id: 'code_review',
        type: 'goal',
        bot: roles.codeReview,
        depends: ['development', 'orchestrator_route_cr'],
        inputs: [
          { from: 'development' },
          { from: 'orchestrator_route_cr' },
        ],
        goal: '你是 BM代码审核。围绕正确性、安全性、兼容性、性能和可维护性执行代码审核，输出 blocker、non-blocker、建议、结论摘要和是否建议进入测试阶段；'
          + '若本轮是测试失败后的返修审查，要重点核对修复是否覆盖测试反馈、是否引入回归，以及是否可以重新进入测试；'
          + '必要时在技术设计文档中补充审查意见或引用对应章节；不直接改代码。',
      },
      {
        id: 'orchestrator_route_test',
        type: 'goal',
        bot: roles.orchestrator,
        depends: ['development', 'orchestrator_route_cr', 'code_review'],
        inputs: [
          { from: 'development' },
          { from: 'code_review' },
          { from: 'orchestrator_route_cr' },
        ],
        humanGate: {
          prompt: 'BM代码审核阶段已完成。请人工检查代码审核结论、关键风险和产出内容；确认后再继续进入 BM测试专家 阶段。'
            + '若需要细看，请打开 Web 详情查看完整运行产物。',
        },
        goal: '你是 BM调度者。在人工确认通过后，收敛代码审核结论以及相关文档链接，形成给 BM测试专家 的测试任务包；'
          + '如果代码审核提出 blocker，也要显式写出阻塞项、涉及文档和回退建议，供后续测试或返修判断。',
      },
      {
        id: 'testing',
        type: 'goal',
        bot: roles.test,
        depends: ['development', 'code_review', 'orchestrator_route_test'],
        inputs: [
          { from: 'development' },
          { from: 'code_review' },
          { from: 'orchestrator_route_test' },
        ],
        revisitTo: ['orchestrator_route_dev'],
        goal: '你是 BM测试专家。基于研发产出、代码审核结论和飞书文档，给出测试策略、测试执行/回归验证结果、问题清单、风险评估和是否建议进入部署阶段；'
          + '并把核心结果落到“XX测试文档”；'
          + '若测试未通过、需要返修，必须在 result.json 中输出 { "status": "revisit", "revisitTo": "orchestrator_route_dev", "reason": "..." }，让流程回到 BM调度者 -> BM研发专家 -> BM代码审核 -> BM测试专家 继续循环；'
          + '只有测试通过或给出明确的最小验证通过结论时，才结束回流并进入部署阶段。',
      },
      {
        id: 'orchestrator_route_deploy',
        type: 'goal',
        bot: roles.orchestrator,
        depends: ['testing', 'orchestrator_route_test'],
        inputs: [
          { from: 'testing' },
          { from: 'orchestrator_route_test' },
        ],
        goal: '你是 BM调度者。收敛测试结论、测试文档和技术文档，形成给 BM部署专家 的部署/环境动作包；'
          + '如果本次无需实际部署，也要在部署包里写清楚 not_applicable 的依据和后续建议。'
          + '保持严格串行流转：先部署，部署结果回来后再决定是否派给 BM文档大师。',
      },
      {
        id: 'deployment',
        type: 'goal',
        bot: roles.deploy,
        depends: ['testing', 'orchestrator_route_deploy'],
        inputs: [
          { from: 'testing' },
          { from: 'orchestrator_route_deploy' },
        ],
        goal: '你是 BM部署专家。基于上游部署包给出部署执行、环境验证、发布状态、日志/诊断摘要，并把关键发布信息回填到相关飞书文档或部署说明；'
          + '若本任务无需实际部署，请输出 not_applicable、原因和建议的后续环境动作。',
      },
      {
        id: 'orchestrator_route_doc',
        type: 'goal',
        bot: roles.orchestrator,
        depends: ['testing', 'deployment'],
        inputs: [
          { from: 'testing' },
          { from: 'deployment' },
        ],
        goal: '你是 BM调度者。基于需求/原型/技术/测试/部署各文档，整理给 BM文档大师 的归档任务包；'
          + '明确最终结论、产出位置、发布状态和未决风险，再派给文档阶段。'
          + '不要跳过调度者直接让部署专家联系 BM文档大师。',
      },
      {
        id: 'documentation',
        type: 'goal',
        bot: roles.doc,
        depends: ['product_analysis', 'development', 'testing', 'deployment', 'orchestrator_route_doc'],
        inputs: [
          { from: 'product_analysis' },
          { from: 'development' },
          { from: 'testing' },
          { from: 'deployment' },
          { from: 'orchestrator_route_doc' },
        ],
        goal: '你是 BM文档大师。基于已有飞书文档与产出整理正式文档/归档摘要，覆盖需求结论、原型说明、实现说明、测试结果、部署信息和未决风险；'
          + '不创造新的技术结论。',
      },
      {
        id: 'orchestrator_closeout',
        type: 'goal',
        bot: roles.orchestrator,
        depends: ['code_review', 'testing', 'deployment', 'documentation', 'orchestrator_route_doc'],
        inputs: [
          { from: 'code_review' },
          { from: 'testing' },
          { from: 'deployment' },
          { from: 'documentation' },
          { from: 'orchestrator_route_doc' },
        ],
        goal: '你是 BM调度者。汇总整条链路的最终状态，给用户形成完整收口：已完成、未完成、风险、源码工程位置、飞书文档链接、后续建议和当前负责人；'
          + '结论必须引用各阶段真实产出，不要重新发明事实。',
      },
    ],
  });

  const specTemplate = validateSpecTemplate({
    schemaVersion: 1,
    title: DEFAULT_BM_FULL_PIPELINE_NAME,
    requirement: '让 7 个 BM 角色按固定顺序自动推进完整研发流程，并在代码审核后做人审卡确认',
    acceptance: '形成从调度、产品、研发、代码审核、人审确认、测试、部署、文档到最终收口的完整产物链',
    nodes: [
      {
        sketchId: 'orchestrator_intake',
        goal: '调度者接单并拆解阶段',
        input_needs: ['用户请求 user_request'],
        expected_outputs: ['任务板', '产品任务包', '飞书文档协作方案'],
        acceptance: '任务边界、阶段和验收标准明确',
        risk_gate: false,
        unknowns: [],
      },
      {
        sketchId: 'product_analysis',
        goal: '产品专家澄清需求',
        input_needs: ['调度者任务包'],
        expected_outputs: ['需求设计文档', '原型设计文档', '验收标准', '风险清单'],
        acceptance: '产品边界、文档链接和验收标准完整可执行',
        risk_gate: false,
        unknowns: [],
      },
      {
        sketchId: 'orchestrator_route_dev',
        goal: '调度者整理研发任务包',
        input_needs: ['产品阶段结论'],
        expected_outputs: ['研发任务包', '上游文档链接集', '测试失败时的返修说明'],
        acceptance: '研发目标、边界、约束、返修背景和需引用的文档清楚',
        risk_gate: false,
        unknowns: [],
      },
      {
        sketchId: 'development',
        goal: '研发专家实现并回报',
        input_needs: ['研发任务包'],
        expected_outputs: ['技术设计文档', '源码工程', '验证记录', '风险说明', '返修说明'],
        acceptance: '实现/修复产出和技术文档可供代码审核使用',
        risk_gate: false,
        unknowns: [],
      },
      {
        sketchId: 'orchestrator_route_cr',
        goal: '调度者生成代码审核任务包',
        input_needs: ['研发阶段产出'],
        expected_outputs: ['代码审核任务包', '技术文档/源码引用'],
        acceptance: '审查重点、上下文和引用材料充分',
        risk_gate: false,
        unknowns: [],
      },
      {
        sketchId: 'code_review',
        goal: '代码审核专家执行审查',
        input_needs: ['代码审核任务包', '研发产出'],
        expected_outputs: ['blocker/non-blocker 列表', '审查结论', '返修覆盖性判断'],
        acceptance: '代码质量和返修覆盖性结论明确可追溯',
        risk_gate: false,
        unknowns: [],
      },
      {
        sketchId: 'orchestrator_route_test',
        goal: '调度者在人审通过后进入测试阶段',
        input_needs: ['代码审核结论'],
        expected_outputs: ['测试任务包', '人审确认记录', '待验证文档链接'],
        acceptance: '人工确认后才进入测试',
        risk_gate: true,
        unknowns: [],
      },
      {
        sketchId: 'testing',
        goal: '测试专家完成验证',
        input_needs: ['测试任务包', '研发与审查产出'],
        expected_outputs: ['测试文档', '测试结果', '回归风险评估', '失败时的返修回流指令'],
        acceptance: '测试文档和测试结论能支撑进入部署，或在失败时触发返修回流',
        risk_gate: false,
        unknowns: [],
      },
      {
        sketchId: 'orchestrator_route_deploy',
        goal: '调度者整理部署任务包',
        input_needs: ['测试结论'],
        expected_outputs: ['部署任务包', '测试/技术文档引用'],
        acceptance: '部署专家可以直接接手，且保持串行流转',
        risk_gate: false,
        unknowns: [],
      },
      {
        sketchId: 'deployment',
        goal: '部署专家执行部署或给出不部署结论',
        input_needs: ['部署任务包'],
        expected_outputs: ['部署结果或 not_applicable 说明', '部署说明更新'],
        acceptance: '部署状态、文档更新或不部署原因清晰',
        risk_gate: false,
        unknowns: [],
      },
      {
        sketchId: 'orchestrator_route_doc',
        goal: '调度者基于部署结果整理文档任务包',
        input_needs: ['测试结论', '部署结果'],
        expected_outputs: ['文档任务包', '全链路文档链接集'],
        acceptance: '文档大师能在不追问其他专家的前提下直接归档',
        risk_gate: false,
        unknowns: [],
      },
      {
        sketchId: 'documentation',
        goal: '文档大师整理归档',
        input_needs: ['文档任务包', '前序阶段产出'],
        expected_outputs: ['归档文档', '总结摘要', '文档目录/索引'],
        acceptance: '文档完整覆盖需求、原型、实现、测试、部署',
        risk_gate: false,
        unknowns: [],
      },
      {
        sketchId: 'orchestrator_closeout',
        goal: '调度者对用户完成最终收口',
        input_needs: ['部署结果', '文档归档', '测试结论'],
        expected_outputs: ['最终总结', '风险与后续', '源码与飞书文档清单'],
        acceptance: '用户能看到完整闭环结果和对应文档资产',
        risk_gate: false,
        unknowns: [],
      },
    ],
  });

  return validateSavedWorkflowRevisionDraft({
    inputs: {
      user_request: {
        type: 'string',
        required: true,
        description: '本次要推进的用户需求或任务描述',
      },
    },
    contextRefs: [],
    specTemplate,
    specStatus: 'current',
    dagTemplate,
    safety: {
      gateDigest: computeSavedWorkflowGateDigest(dagTemplate),
      sideEffects: computeSavedWorkflowSideEffects(dagTemplate),
    },
  });
}

export async function installBmFullPipelineWorkflow(
  input: InstallBmFullPipelineWorkflowInput,
): Promise<InstallBmFullPipelineWorkflowResult> {
  const scope = normalizeChatScope(input.context);
  const workflowId = input.workflowId ?? bmFullPipelineWorkflowId(input.context);
  const displayName = input.displayName?.trim() || DEFAULT_BM_FULL_PIPELINE_NAME;
  const revision = buildBmFullPipelineRevision(input.roles);

  try {
    const created = await createSavedWorkflow(input.dataDir, {
      workflowId,
      displayName,
      aliases: ['bm_full_pipeline', 'bm_cr_human_gate'],
      owner: input.context.actor,
      scope,
      revision,
      publish: true,
      now: input.now,
    });
    return { ...created, installStatus: 'created' };
  } catch (error) {
    if (!(error instanceof SavedWorkflowConflictError)) throw error;
  }

  const existing = await loadCurrentSavedWorkflow(input.dataDir, workflowId, {
    revision: 'latest',
    requireActive: false,
  });
  if (
    existing.metadata.owner.openId !== input.context.actor.openId
    || existing.metadata.owner.larkAppId !== input.context.actor.larkAppId
  ) {
    throw new SavedWorkflowConflictError(
      `BM 完整流程模板 ${workflowId} 已存在，但 owner 不同（${existing.metadata.owner.larkAppId}/${existing.metadata.owner.openId}）`,
    );
  }
  if (
    existing.metadata.scope.kind !== 'chat'
    || existing.metadata.scope.chatId !== scope.chatId
  ) {
    throw new SavedWorkflowConflictError(
      `BM 完整流程模板 ${workflowId} 已存在，但 scope 不匹配（existing=${canonicalJsonStringify(existing.metadata.scope)}）`,
    );
  }
  if (
    canonicalJsonStringify(revisionComparableDraft(existing.revision.payload))
    === canonicalJsonStringify(revisionComparableDraft(revision))
  ) {
    return { ...existing, installStatus: 'unchanged' };
  }

  const updated = await appendSavedWorkflowRevision(input.dataDir, workflowId, {
    actor: input.context.actor,
    revision,
    publish: true,
    now: input.now,
  });
  return { ...updated, installStatus: 'updated' };
}
