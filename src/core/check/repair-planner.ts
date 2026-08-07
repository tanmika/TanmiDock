import { compareCalibrationPlanScope } from '../space/calibration-planner.js';
import type {
  ProjectReferenceRepairTarget,
  SpaceCalibrationPlan,
  StoreSpaceSnapshot,
} from '../space/types.js';
import { debug } from '../../utils/logger.js';
import { createSafeResultLogger } from '../../utils/result-logger.js';
import type {
  CheckResult,
  ConfirmedRepairPlan,
  ConfirmedRepairPlanData,
  IntegrityIssue,
  PlannedSpaceRepairData,
} from './types.js';

const logResultSafely = createSafeResultLogger('check');

function debugResultSafely(message: string, context: string): void {
  logResultSafely(() => debug(message), context);
}

export function integrityRepairCount(issues: IntegrityIssue): number {
  return (
    issues.invalidProjects.length +
    issues.danglingLinks.length +
    issues.orphanLibraries.length +
    issues.staleReferences.length +
    issues.corruptedStores.length
  );
}

export function hasSpaceCalibrationChoice(space: CheckResult['space']): boolean {
  const plan = space.calibrationPlan;
  const hasReferenceMismatch = space.issues.some((issue) => issue.kind === 'reference-mismatch');
  return Boolean(
    hasReferenceMismatch ||
    (plan && (plan.actions.length > 0 || plan.unregistered.deletableCount > 0))
  );
}

/** 按确认数量消费当前项，避免一个确认键附带处理多个重复问题。 */
export function retainCurrentIssues<T>(
  selected: readonly T[],
  current: readonly T[],
  keyOf: (issue: T) => string
): T[] {
  const remaining = new Map<string, number>();
  for (const item of selected) {
    const key = keyOf(item);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const retained: T[] = [];
  for (const item of current) {
    const key = keyOf(item);
    const count = remaining.get(key) ?? 0;
    if (count === 0) continue;
    retained.push(item);
    remaining.set(key, count - 1);
  }
  return retained;
}

function itemsOutsideConfirmedScope<T>(
  confirmed: readonly T[],
  current: readonly T[],
  keyOf: (item: T) => string
): T[] {
  const retained = retainCurrentIssues(confirmed, current, keyOf);
  const retainedCounts = new Map<string, number>();
  for (const item of retained) {
    const key = keyOf(item);
    retainedCounts.set(key, (retainedCounts.get(key) ?? 0) + 1);
  }
  return current.filter((item) => {
    const key = keyOf(item);
    const count = retainedCounts.get(key) ?? 0;
    if (count === 0) return true;
    retainedCounts.set(key, count - 1);
    return false;
  });
}

function emptyIntegrityRepair(): IntegrityIssue {
  return {
    invalidProjects: [],
    danglingLinks: [],
    orphanLibraries: [],
    missingLibraries: [],
    staleReferences: [],
    corruptedStores: [],
    legacyIntegrityStores: [],
    unknownIntegrityStores: [],
  };
}

/** 纯计算地保留用户确认且当前仍存在的数据问题。 */
export function revalidateIntegritySelection(
  selected: IntegrityIssue,
  current: IntegrityIssue
): IntegrityIssue {
  if (integrityRepairCount(selected) === 0) return emptyIntegrityRepair();
  const revalidated: IntegrityIssue = {
    invalidProjects: retainCurrentIssues(
      selected.invalidProjects,
      current.invalidProjects,
      (issue) => JSON.stringify([issue.hash, issue.path])
    ),
    danglingLinks: retainCurrentIssues(selected.danglingLinks, current.danglingLinks, (issue) =>
      JSON.stringify([
        issue.path,
        issue.projectHash,
        issue.dep.libName,
        issue.dep.commit,
        issue.dep.platform,
        issue.dep.linkedPath,
        issue.dep.scope ?? '',
      ])
    ),
    orphanLibraries: retainCurrentIssues(
      selected.orphanLibraries,
      current.orphanLibraries,
      (issue) => JSON.stringify([issue.libName, issue.commit, issue.path])
    ),
    missingLibraries: [],
    staleReferences: retainCurrentIssues(
      selected.staleReferences,
      current.staleReferences,
      (issue) => JSON.stringify([issue.libKey, issue.projectHash])
    ),
    corruptedStores: retainCurrentIssues(
      selected.corruptedStores,
      current.corruptedStores,
      (issue) =>
        JSON.stringify([issue.libName, issue.commit, issue.platform, issue.kind ?? 'integrity'])
    ),
    legacyIntegrityStores: [],
    unknownIntegrityStores: [],
  };
  debugResultSafely(
    `[check] 锁内数据目标复核完成: selected=${integrityRepairCount(selected)}, ` +
      `current=${integrityRepairCount(current)}, retained=${integrityRepairCount(revalidated)}, ` +
      `disappeared=${integrityRepairCount(selected) - integrityRepairCount(revalidated)}`,
    'integrity-selection-revalidation-complete'
  );
  return revalidated;
}

export function referenceTargetKey(target: ProjectReferenceRepairTarget): string {
  return JSON.stringify([
    target.id.libName,
    target.id.commit,
    target.platform,
    target.projectHash,
    target.evidencePath,
  ]);
}

export interface ReferenceTargetScopeComparison {
  retained: ProjectReferenceRepairTarget[];
  addedOrChanged: ProjectReferenceRepairTarget[];
  disappearedCount: number;
}

/**
 * 使用完整目标身份和重复数量比较引用范围。确认目标可以消失，新增或身份变化必须停止执行。
 */
export function compareReferenceTargetScope(
  confirmed: readonly ProjectReferenceRepairTarget[],
  current: readonly ProjectReferenceRepairTarget[]
): ReferenceTargetScopeComparison {
  const retained = retainCurrentIssues(confirmed, current, referenceTargetKey);
  const addedOrChanged = itemsOutsideConfirmedScope(confirmed, current, referenceTargetKey);
  return {
    retained,
    addedOrChanged,
    disappearedCount: confirmed.length - retained.length,
  };
}

function referenceTargetsFromIssues(
  issues: CheckResult['space']['issues']
): ProjectReferenceRepairTarget[] {
  return issues
    .filter((issue) => issue.kind === 'reference-mismatch')
    .map((issue) => {
      if (!issue.platform || !issue.projectHash || !issue.evidencePath) {
        throw new Error('引用差异缺少可安全修复的目标信息，请重新运行 td check');
      }
      return {
        id: structuredClone(issue.id),
        platform: issue.platform,
        projectHash: issue.projectHash,
        evidencePath: issue.evidencePath,
      };
    });
}

function planSpaceRepair(input: {
  sourceSpace: CheckResult['space'];
  currentSnapshot: StoreSpaceSnapshot;
  currentPlan: SpaceCalibrationPlan;
  storeRoot: string;
  deleteUnregistered: boolean;
}): PlannedSpaceRepairData {
  const authorizedPlan = input.sourceSpace.calibrationPlan;
  if (!authorizedPlan) {
    throw new Error('缺少用户确认的空间校准计划，请重新运行 td check');
  }
  const scopeComparison = compareCalibrationPlanScope(authorizedPlan, input.currentPlan);
  if (!scopeComparison.allowed) {
    for (const action of scopeComparison.unauthorizedActions) {
      debugResultSafely(
        `[check] 未经确认的空间登记动作: ${JSON.stringify(action)}`,
        'unauthorized-space-action'
      );
    }
    for (const target of scopeComparison.unauthorizedTargets) {
      debugResultSafely(
        `[check] 未经确认的未登记平台: lib=${target.id.libName}, commit=${target.id.commit}, ` +
          `platform=${target.platform}, path=${target.physicalPath}, measured=${target.measured.bytes}, ` +
          `reference=${target.referenceStatus}, projects=${target.projectRefs.join(',') || 'none'}, ` +
          `warnings=${target.referenceWarnings.join(' | ') || 'none'}`,
        `unauthorized-unregistered-target:${target.id.libName}:${target.id.commit}:${target.platform}`
      );
    }
    throw new Error('确认后空间状态出现新增或变化项，本次未执行修复，请重新运行 td check');
  }

  const confirmedTargets = referenceTargetsFromIssues(input.sourceSpace.issues);
  const currentTargets = referenceTargetsFromIssues(input.currentSnapshot.issues);
  const referenceComparison = compareReferenceTargetScope(confirmedTargets, currentTargets);
  if (referenceComparison.addedOrChanged.length > 0) {
    for (const target of referenceComparison.addedOrChanged) {
      debugResultSafely(
        `[check] 未经确认的引用修复目标: lib=${target.id.libName}, commit=${target.id.commit}, ` +
          `platform=${target.platform}, project=${target.projectHash}, path=${target.evidencePath}`,
        `unauthorized-reference-target:${target.id.libName}:${target.id.commit}:${target.platform}:${target.projectHash}`
      );
    }
    throw new Error('确认后引用目标出现新增或身份变化，本次未执行修复，请重新运行 td check');
  }
  const referenceTargets = referenceComparison.retained;
  debugResultSafely(
    `[check] 空间与引用范围复核结果: sourcePlan=${authorizedPlan.id}, ` +
      `currentPlan=${input.currentPlan.id}, actions=${input.currentPlan.actions.length}, ` +
      `unregistered=${input.currentPlan.unregistered.targets.length}, ` +
      `confirmedReferences=${confirmedTargets.length}, retainedReferences=${referenceTargets.length}, ` +
      `disappearedReferences=${referenceComparison.disappearedCount}`,
    `space-reference-scope-revalidation:${authorizedPlan.id}:${input.currentPlan.id}`
  );
  return {
    snapshot: structuredClone(input.currentSnapshot),
    plan: structuredClone(input.currentPlan),
    referenceTargets: structuredClone(referenceTargets),
    deleteUnregistered: input.deleteUnregistered,
  };
}

function freezeRecursively<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value as Record<string, unknown>)) freezeRecursively(child);
  return Object.freeze(value);
}

/**
 * 根据协调器提供的当前数据生成可序列化计划。此函数不读取 Registry、Store 或创建服务。
 */
export function createConfirmedRepairPlan(input: {
  selectedIntegrity: IntegrityIssue;
  currentIntegrity: IntegrityIssue;
  sourceSpace: CheckResult['space'];
  currentSnapshot?: StoreSpaceSnapshot;
  currentSpacePlan?: SpaceCalibrationPlan;
  storeRoot: string;
  calibrateSpace: boolean;
  deleteUnregistered: boolean;
}): ConfirmedRepairPlan {
  const integrity = revalidateIntegritySelection(input.selectedIntegrity, input.currentIntegrity);
  let space: PlannedSpaceRepairData | undefined;
  if (input.calibrateSpace) {
    if (!input.currentSnapshot || !input.currentSpacePlan) {
      throw new Error('空间复核缺少当前快照或计划，请重新运行 td check');
    }
    space = planSpaceRepair({
      sourceSpace: input.sourceSpace,
      currentSnapshot: input.currentSnapshot,
      currentPlan: input.currentSpacePlan,
      storeRoot: input.storeRoot,
      deleteUnregistered: input.deleteUnregistered,
    });
  }
  const cloned: ConfirmedRepairPlanData = structuredClone({
    storeRoot: input.storeRoot,
    selectedIntegrityCount: integrityRepairCount(input.selectedIntegrity),
    integrity,
    ...(space ? { space } : {}),
  });
  return freezeRecursively(cloned) as ConfirmedRepairPlan;
}
