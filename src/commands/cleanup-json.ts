/**
 * clean 与 cache prune 共用的机器可读输出格式。
 * 只负责把清理计划与执行结果转换为稳定的 JSON 字段，不参与清理判断。
 */
import type { CleanupExecutionResult, CleanupPlan, SpaceAmount } from '../core/space/types.js';

export function amountJson(amount: SpaceAmount): Record<string, unknown> {
  return { bytes: amount.bytes, quality: amount.quality, basis: amount.basis };
}

export function cleanupPlanJson(plan: CleanupPlan): Record<string, unknown> {
  return {
    id: plan.id,
    reason: plan.reason,
    expectedRelease: amountJson(plan.expectedRelease),
    groups: plan.groups.map((group) => ({
      libName: group.id.libName,
      commit: group.id.commit,
      deleteKind: group.deleteKind,
      ...(group.platform ? { platform: group.platform } : {}),
      storeKeys: group.storeKeys,
      expectedRelease: amountJson(group.expectedRelease),
    })),
    warnings: plan.warnings,
  };
}

export function cleanupExecutionJson(result: CleanupExecutionResult): Record<string, unknown> {
  return {
    status: result.status,
    released: amountJson(result.released),
    succeeded: result.succeeded.map((item) => ({
      libName: item.id.libName,
      commit: item.id.commit,
      ...(item.platform ? { platform: item.platform } : {}),
      removedStoreKeys: item.removedStoreKeys,
    })),
    failed: result.failed.map((item) => ({
      libName: item.id.libName,
      commit: item.id.commit,
      ...(item.platform ? { platform: item.platform } : {}),
      message: item.message,
    })),
  };
}
