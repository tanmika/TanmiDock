import { debug } from '../utils/logger.js';
import { createSafeResultLogger } from '../utils/result-logger.js';

const logResultSafely = createSafeResultLogger('repository-url');

/**
 * 仓库地址在变量替换后、请求比较前和外部调用前共用此规则。
 * 只清理两端空白，保留地址内部字符及空地址元数据的既有语义。
 */
export function normalizeRepositoryUrl(url: string, source: string): string {
  const normalized = url.trim();
  if (normalized !== url) {
    // 记录清理位置和结果长度，避免把地址中的凭证写入诊断日志。
    logResultSafely(
      () => debug(
        `[repository-url] 地址清理完成: source=${JSON.stringify(source)}, ` +
          `inputLength=${url.length}, outputLength=${normalized.length}, ` +
          `leadingWhitespace=${url.length - url.trimStart().length}, ` +
          `trailingWhitespace=${url.length - url.trimEnd().length}, action=trim`
      ),
      source
    );
  }
  return normalized;
}

/** 返回独立的元数据副本，避免清理操作改变调用方持有的输入。 */
export function normalizeRepositoryMetadata<
  T extends { url: string; libName?: string; commit?: string; platform?: string }
>(metadata: T, source: string): T {
  const identity = [metadata.libName, metadata.commit, metadata.platform]
    .filter((item) => item !== undefined).join(':');
  return { ...metadata, url: normalizeRepositoryUrl(metadata.url, `${source}:${identity}`) };
}
