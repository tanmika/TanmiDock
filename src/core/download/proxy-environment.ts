import type { ProxyConfig } from '../../types/index.js';

/** 进程内代理配置。每次命令启动时复制，避免并行命令读取后续请求的配置。 */
class ProxyEnvironmentProvider {
  private proxyEnv: Readonly<Record<string, string>> = Object.freeze({});

  setProxyConfig(proxy: ProxyConfig | undefined): void {
    const next: Record<string, string> = {};
    if (proxy?.http) {
      next.HTTP_PROXY = proxy.http;
      next.http_proxy = proxy.http;
    }
    if (proxy?.https) {
      next.HTTPS_PROXY = proxy.https;
      next.https_proxy = proxy.https;
    }
    if (proxy?.noProxy?.length) {
      const value = proxy.noProxy.join(',');
      next.NO_PROXY = value;
      next.no_proxy = value;
    }
    this.proxyEnv = Object.freeze(next);
  }

  snapshot(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return { ...process.env, ...this.proxyEnv, ...(extra ?? {}) };
  }

  hasProxy(): boolean {
    return Object.keys(this.proxyEnv).length > 0;
  }
}

export const proxyEnvironment = new ProxyEnvironmentProvider();

export function setProxyConfig(proxy: ProxyConfig | undefined): void {
  proxyEnvironment.setProxyConfig(proxy);
}

export function getProxyEnvironmentSnapshot(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return proxyEnvironment.snapshot(extra);
}

export function isProxyConfigured(): boolean {
  return proxyEnvironment.hasProxy();
}
