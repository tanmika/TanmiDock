import * as logger from '../../utils/logger.js';
import { processRunner, sanitizeProcessLogText, type ProcessResult } from './process-runner.js';
import { setProxyConfig } from './proxy-environment.js';

const CODEPAC_CMD = 'codepac';
const MIN_GIT_VERSION = '2.22.0';

export interface CommandProbeResult {
  ok: boolean;
  command: string;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface CodepacEnvironmentCheck {
  ok: boolean;
  codepacCommand: { ok: boolean; command: string; path?: string; message: string; error?: string };
  git: { ok: boolean; command: string; minimumVersion: string; version?: string; raw?: string; message: string; error?: string };
  gitLfs: { ok: boolean; commands: { gitLfsVersion: CommandProbeResult; gitLfsSubcommand: CommandProbeResult }; message: string };
  codepacVersion: { ok: boolean; command: string; version?: string; raw?: string; message: string; error?: string };
}

function extractVersion(text: string): string | null {
  const match = text.match(/(\d+\.\d+\.\d+)/);
  return match ? match[1] : null;
}

function compareVersions(left: string, right: string): number {
  const a = left.split('.').map(Number); const b = right.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) { if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0) ? 1 : -1; }
  return 0;
}

function toProbe(command: string, result: ProcessResult): CommandProbeResult {
  const error = result.startError?.message;
  return { ok: result.started && result.exitCode === 0, command, stdout: result.stdoutTail, stderr: result.stderrTail, ...(error ? { error } : {}) };
}

async function probe(command: string): Promise<CommandProbeResult> {
  const result = await processRunner.run({ command, args: [], cwd: process.cwd(), mode: 'shell-probe' });
  // 环境探针统一保留执行器事实，避免把启动失败误认为命令成功。
  return toProbe(command, result);
}

export function configureProxy(proxy: Parameters<typeof setProxyConfig>[0]): void { setProxyConfig(proxy); }

export async function isCodepacInstalled(): Promise<boolean> {
  const result = await probe(`command -v ${CODEPAC_CMD}`);
  logger.debug(
    `[codepac-env] CodePac 安装检测完成: command="${result.command}", ok=${result.ok}, ` +
      `pathPresent=${result.stdout.trim().length > 0}, error="${sanitizeProcessLogText(result.error ?? result.stderr.trim())}"`
  );
  return result.ok && result.stdout.trim().length > 0;
}

export async function checkCodepacEnvironment(): Promise<CodepacEnvironmentCheck> {
  const commandProbe = await probe('command -v codepac');
  const gitProbe = await probe('git --version');
  const gitRaw = gitProbe.stdout.trim() || gitProbe.stderr.trim();
  const gitVersion = extractVersion(gitRaw);
  const gitOk = gitProbe.ok && !!gitVersion && compareVersions(gitVersion, MIN_GIT_VERSION) >= 0;
  const gitLfsVersion = await probe('git-lfs --version');
  const gitLfsSubcommand = await probe('git lfs --version');
  const versionProbe = await probe('codepac --version');
  const versionRaw = versionProbe.stdout.trim() || versionProbe.stderr.trim();
  const result: CodepacEnvironmentCheck = {
    ok: commandProbe.ok && gitOk && gitLfsVersion.ok && gitLfsSubcommand.ok && versionProbe.ok,
    codepacCommand: { ok: commandProbe.ok, command: commandProbe.command, path: commandProbe.ok ? commandProbe.stdout.trim() : undefined, message: commandProbe.ok ? `已找到: ${commandProbe.stdout.trim()}` : '未找到 codepac 命令', error: commandProbe.error || commandProbe.stderr.trim() || undefined },
    git: { ok: gitOk, command: gitProbe.command, minimumVersion: MIN_GIT_VERSION, version: gitVersion ?? undefined, raw: gitRaw || undefined, message: gitOk ? `${gitVersion} 可用` : gitProbe.ok ? `Git 版本需不低于 ${MIN_GIT_VERSION}${gitVersion ? `，当前 ${gitVersion}` : ''}` : '无法执行 git --version', error: gitProbe.error || gitProbe.stderr.trim() || undefined },
    gitLfs: { ok: gitLfsVersion.ok && gitLfsSubcommand.ok, commands: { gitLfsVersion, gitLfsSubcommand }, message: gitLfsVersion.ok && gitLfsSubcommand.ok ? '已安装' : 'Git LFS 不可用' },
    codepacVersion: { ok: versionProbe.ok, command: versionProbe.command, version: versionProbe.ok ? versionRaw : undefined, raw: versionRaw || undefined, message: versionProbe.ok ? versionRaw || '可执行' : 'codepac --version 执行失败', error: versionProbe.error || versionProbe.stderr.trim() || undefined },
  };
  logger.debug(`[codepac-env] 环境检测完成: codepac=${result.codepacCommand.ok}, git=${result.git.ok}, gitRaw="${sanitizeProcessLogText(gitRaw)}", gitVersion="${gitVersion ?? ''}", gitLfs=${result.gitLfs.ok}, version=${result.codepacVersion.ok}, ok=${result.ok}`);
  return result;
}
