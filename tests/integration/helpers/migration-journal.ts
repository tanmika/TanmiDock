import fs from 'fs/promises';
import {
  MigrationJournal,
  type MigrationPhase,
} from '../../../src/core/space/migration-journal.js';

/**
 * 将真实迁移日志推进到指定的持久阶段，供中断恢复集成测试构造现场。
 * 阶段转换仍由 MigrationJournal 校验；助手只补充 promoted 阶段要求的目录身份。
 */
export async function advanceMigrationJournal(
  journal: MigrationJournal,
  targetPhase: MigrationPhase
): Promise<void> {
  const phaseOrder = [
    'prepared',
    'copying',
    'copied',
    'promoting',
    'promoted',
    'configSwitched',
    'linksUpdating',
    'linksUpdated',
    'sourcePreserved',
    'sourceRemoved',
  ] as const;
  const targetIndex = phaseOrder.indexOf(targetPhase);
  while (journal.getData().phase !== targetPhase) {
    const data = journal.getData();
    if (data.phase === 'promoting') {
      const destinationStat = await fs.stat(data.destinationPath);
      await journal.markPromoted(destinationStat.dev, destinationStat.ino);
      continue;
    }
    if (data.phase === 'linksUpdated' && targetPhase === 'sourceRemoved') {
      await journal.update('sourceRemoved');
      continue;
    }
    const currentIndex = phaseOrder.indexOf(data.phase);
    const nextPhase = phaseOrder[currentIndex + 1];
    if (currentIndex < 0 || currentIndex >= targetIndex || nextPhase === undefined) {
      throw new Error(`cannot advance migration journal from ${data.phase} to ${targetPhase}`);
    }
    await journal.update(nextPhase);
  }
}
