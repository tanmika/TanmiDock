import fs from 'fs/promises';
import path from 'path';
import { debug } from '../utils/logger.js';
import { processRunner } from './download/process-runner.js';

const ROOT_FILE_MODES = new Set(['100644', '100755', '120000']);
const GIT_INDEX_OUTPUT_LIMIT = 16 * 1024 * 1024;

export interface SharedRootArtifactInspection {
  status: 'healthy' | 'repair-required' | 'unknown';
  expectedFiles: string[];
  missingFiles: string[];
  evidence: 'git-index' | 'unavailable';
  reason?: string;
}

export interface RootArtifactPresenceInspection {
  expectedFiles: string[];
  missingFiles: string[];
}

interface GitIndexEntry {
  mode: string;
  stage: string;
  filePath: string;
}

function parseGitIndexEntries(output: string): GitIndexEntry[] {
  return output
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const match = /^(\d{6}) [0-9a-f]+ (\d+)\t([\s\S]+)$/i.exec(line);
      if (!match) return undefined;
      return { mode: match[1], stage: match[2], filePath: match[3] };
    })
    .filter((entry): entry is GitIndexEntry => entry !== undefined);
}

function isSafeRootIndexFile(filePath: string): boolean {
  return Boolean(
    filePath &&
    filePath !== '.' &&
    filePath !== '..' &&
    !filePath.includes('/') &&
    !filePath.includes('\\') &&
    !/[\0\r\n]/.test(filePath)
  );
}

function formatLogFileList(filePaths: string[]): string {
  return filePaths.map((filePath) => filePath.replace(/[\t\r\n]/g, '?')).join(',') || 'none';
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

export async function inspectRootArtifactPresence(
  rootPath: string,
  expectedFiles: string[]
): Promise<RootArtifactPresenceInspection> {
  const safeExpectedFiles = [...new Set(expectedFiles.filter(isSafeRootIndexFile))].sort();
  const missingFiles: string[] = [];
  for (const fileName of safeExpectedFiles) {
    if (!(await pathExists(path.join(rootPath, fileName)))) missingFiles.push(fileName);
  }
  return { expectedFiles: safeExpectedFiles, missingFiles };
}

/**
 * CodePac 的 cone sparse 会保留仓库根直属文件。Store `_shared` 应完整承载这些
 * 文件；Git 索引用于识别早期轻量下载因 no-cone 规则遗漏的历史内容。
 */
export async function inspectSharedRootArtifacts(
  storePath: string,
  identity: { stage: string; libName: string; commit: string }
): Promise<SharedRootArtifactInspection> {
  const sharedPath = path.join(storePath, identity.libName, identity.commit, '_shared');
  const gitDir = path.join(sharedPath, '.git');
  const indexPath = path.join(gitDir, 'index');
  debug(
    `[shared-root] 检查开始: stage=${identity.stage}, lib=${identity.libName}, ` +
    `commit=${identity.commit}, shared=${sharedPath}, index=${indexPath}, source=git-index`
  );

  if (!(await pathExists(indexPath))) {
    const result: SharedRootArtifactInspection = {
      status: 'unknown',
      expectedFiles: [],
      missingFiles: [],
      evidence: 'unavailable',
      reason: 'git-index-missing',
    };
    debug(
      `[shared-root] 检查完成: stage=${identity.stage}, lib=${identity.libName}, ` +
      `commit=${identity.commit}, status=${result.status}, reason=${result.reason}, ` +
      'expected=none, missing=none, action=keep-current-state'
    );
    return result;
  }

  let output: string;
  try {
    let collected = '';
    let exceededOutputLimit = false;
    const execution = await processRunner.run({
      command: 'git',
      args: ['--git-dir', gitDir, 'ls-files', '--stage', '-z'],
      cwd: sharedPath,
      mode: 'argv',
      timeoutMs: 5000,
      onStdoutChunk: (chunk) => {
        if (exceededOutputLimit) return;
        if (collected.length + chunk.length > GIT_INDEX_OUTPUT_LIMIT) {
          exceededOutputLimit = true;
          return;
        }
        collected += chunk;
      },
    });
    if (
      !execution.started ||
      execution.timedOut ||
      execution.signal ||
      execution.exitCode !== 0 ||
      exceededOutputLimit
    ) {
      const reason = exceededOutputLimit
        ? 'output-limit'
        : !execution.started
          ? 'start-failed'
          : execution.timedOut
            ? 'timeout'
            : execution.signal
              ? `signal-${execution.signal}`
              : `exit-${execution.exitCode ?? 'unknown'}`;
      throw Object.assign(new Error(
        execution.stderrTail.trim() || `git index inspection failed: ${reason}`
      ), { code: reason });
    }
    output = collected;
  } catch (error) {
    const fileError = error as NodeJS.ErrnoException;
    const result: SharedRootArtifactInspection = {
      status: 'unknown',
      expectedFiles: [],
      missingFiles: [],
      evidence: 'unavailable',
      reason: `git-index-unreadable:${fileError.code ?? 'unknown'}`,
    };
    debug(
      `[shared-root] 检查完成: stage=${identity.stage}, lib=${identity.libName}, ` +
      `commit=${identity.commit}, status=${result.status}, reason=${result.reason}, ` +
      `message=${fileError.message}, expected=none, missing=none, action=keep-current-state`
    );
    return result;
  }

  const expectedFiles = [...new Set(
    parseGitIndexEntries(output)
      .filter((entry) =>
        entry.stage === '0' &&
        ROOT_FILE_MODES.has(entry.mode) &&
        isSafeRootIndexFile(entry.filePath)
      )
      .map((entry) => entry.filePath)
  )].sort();
  const missingFiles: string[] = [];
  for (const fileName of expectedFiles) {
    if (!(await pathExists(path.join(sharedPath, fileName)))) missingFiles.push(fileName);
  }

  const result: SharedRootArtifactInspection = {
    status: missingFiles.length > 0 ? 'repair-required' : 'healthy',
    expectedFiles,
    missingFiles,
    evidence: 'git-index',
  };
  debug(
    `[shared-root] 检查完成: stage=${identity.stage}, lib=${identity.libName}, ` +
    `commit=${identity.commit}, status=${result.status}, evidence=${result.evidence}, ` +
    `expected=${formatLogFileList(expectedFiles)}, missing=${formatLogFileList(missingFiles)}, ` +
    `action=${result.status === 'repair-required' ? 'download-current-platform-and-replace-shared' : 'keep-current-state'}`
  );
  return result;
}

export const sharedRootInspectorInternals = { parseGitIndexEntries, isSafeRootIndexFile };
