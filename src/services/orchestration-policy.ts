import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { config } from '../config.js';

const PACKAGED_POLICY_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../data/orchestration-policies',
);

export interface OrchestrationPolicyActor {
  appId?: string;
  name?: string;
  role?: string;
}

export type StrictBmExpertRole =
  | 'product'
  | 'dev'
  | 'code_review'
  | 'deploy'
  | 'test'
  | 'doc';

export interface StrictBmRoleAppIds {
  orchestrator: string;
  product: string;
  dev: string;
  codeReview: string;
  deploy: string;
  test: string;
  doc: string;
}

export interface OrchestrationPolicyRules {
  singleBotDispatchOnly?: boolean;
  forbidExpertDispatch?: boolean;
  forbidExpertToExpertMention?: boolean;
  requireReportBackToOrchestrator?: boolean;
  requireSingleExpertPerSubtopic?: boolean;
  rejectDirectExpertCollaboration?: boolean;
}

export interface OrchestrationPolicyEnforcement {
  onViolation?: string;
  replyMessage?: string;
  logViolations?: boolean;
}

export interface OrchestrationPolicy {
  version?: number;
  mode?: string;
  enabled?: boolean;
  description?: string;
  orchestrator?: OrchestrationPolicyActor;
  experts?: OrchestrationPolicyActor[];
  rules?: OrchestrationPolicyRules;
  enforcement?: OrchestrationPolicyEnforcement;
}

export function orchestrationPolicyPath(
  chatId: string,
  dataDir = config.session.dataDir,
): string {
  return join(dataDir, 'orchestration-policies', `${chatId}.json`);
}

function packagedOrchestrationPolicyPath(chatId: string): string {
  return join(PACKAGED_POLICY_DIR, `${chatId}.json`);
}

export function loadOrchestrationPolicy(
  chatId: string | undefined,
  dataDir = config.session.dataDir,
): OrchestrationPolicy | null {
  const trimmed = chatId?.trim();
  if (!trimmed) return null;

  const primary = orchestrationPolicyPath(trimmed, dataDir);
  const fallback = packagedOrchestrationPolicyPath(trimmed);
  const filePath = existsSync(primary) ? primary : fallback;
  if (!existsSync(filePath)) return null;

  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as OrchestrationPolicy;
  } catch {
    return null;
  }
}

export function isStrictBmPolicy(
  policy: OrchestrationPolicy | null | undefined,
): policy is OrchestrationPolicy {
  return !!policy
    && policy.mode === 'bm_strict'
    && policy.enabled !== false
    && !!policy.orchestrator?.appId;
}

export function getPolicyOrchestratorAppId(
  policy: OrchestrationPolicy | null | undefined,
): string | undefined {
  return policy?.orchestrator?.appId?.trim() || undefined;
}

export function getPolicyExpertAppIds(
  policy: OrchestrationPolicy | null | undefined,
): string[] {
  return (policy?.experts ?? [])
    .map((expert) => expert.appId?.trim() || '')
    .filter(Boolean);
}

export function getPolicyExpertAppIdByRole(
  policy: OrchestrationPolicy | null | undefined,
  role: StrictBmExpertRole,
): string | undefined {
  return policy?.experts
    ?.find((expert) => expert.role?.trim() === role)
    ?.appId
    ?.trim() || undefined;
}

export function isPolicyOrchestrator(
  policy: OrchestrationPolicy | null | undefined,
  appId: string | undefined,
): boolean {
  const candidate = appId?.trim();
  return !!candidate && candidate === getPolicyOrchestratorAppId(policy);
}

export function isPolicyExpert(
  policy: OrchestrationPolicy | null | undefined,
  appId: string | undefined,
): boolean {
  const candidate = appId?.trim();
  return !!candidate && getPolicyExpertAppIds(policy).includes(candidate);
}

export function isPolicyParticipant(
  policy: OrchestrationPolicy | null | undefined,
  appId: string | undefined,
): boolean {
  return isPolicyOrchestrator(policy, appId) || isPolicyExpert(policy, appId);
}

export function resolveStrictBmRoleAppIds(
  policy: OrchestrationPolicy | null | undefined,
): StrictBmRoleAppIds | null {
  if (!isStrictBmPolicy(policy)) return null;

  const orchestrator = getPolicyOrchestratorAppId(policy);
  const product = getPolicyExpertAppIdByRole(policy, 'product');
  const dev = getPolicyExpertAppIdByRole(policy, 'dev');
  const codeReview = getPolicyExpertAppIdByRole(policy, 'code_review');
  const deploy = getPolicyExpertAppIdByRole(policy, 'deploy');
  const test = getPolicyExpertAppIdByRole(policy, 'test');
  const doc = getPolicyExpertAppIdByRole(policy, 'doc');
  if (!orchestrator || !product || !dev || !codeReview || !deploy || !test || !doc) return null;

  return {
    orchestrator,
    product,
    dev,
    codeReview,
    deploy,
    test,
    doc,
  };
}

export function policyViolationMessage(
  policy: OrchestrationPolicy | null | undefined,
  fallback = '当前群处于严格编排模式，请先回报 BM调度者。',
): string {
  return policy?.enforcement?.replyMessage?.trim() || fallback;
}

export function shouldRejectExpertToExpertMessage(input: {
  policy: OrchestrationPolicy | null | undefined;
  senderAppId?: string;
  receiverAppId?: string;
}): boolean {
  const { policy, senderAppId, receiverAppId } = input;
  if (!isStrictBmPolicy(policy)) return false;
  if (
    policy.rules?.forbidExpertToExpertMention !== true
    && policy.rules?.rejectDirectExpertCollaboration !== true
  ) {
    return false;
  }
  return isPolicyExpert(policy, senderAppId) && isPolicyExpert(policy, receiverAppId);
}

export function shouldForceDispatchCompletionCopy(
  policy: OrchestrationPolicy | null | undefined,
): boolean {
  return isStrictBmPolicy(policy);
}
