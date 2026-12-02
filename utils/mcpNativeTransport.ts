/**
 * MCP 的原生 HTTP 传输（只在 Capacitor 打包版里启用）。
 *
 * 背景：打包后 WebView 的源站从 https://liuyunyun1hao.github.io 变成 https://localhost，
 * 而 MCP 服务端（Serein / Nudge 这类跑在手机上或电脑上的服务）往往按 Origin 白名单校验，
 * 于是浏览器的 CORS 预检/响应直接失败，界面上只剩一句 `Failed to fetch`。
 * CapacitorHttp 走的是系统 HTTP 栈（Android 上是 HttpURLConnection），不经过 WebView
 * 的 CORS 检查，也不受混合内容限制，正好绕开这一层。
 *
 * ⚠️ 代价：CapacitorHttp 会把整个响应缓冲完再交给 JS，不支持流式读取。
 * SullyOS 的 MCP 客户端（mcpFireCore.readSseResponse）本来是边读 SSE 边等匹配的
 * JSON-RPC id、收到就返回，不等服务器关连接。换成缓冲后：
 *   - 服务器发完本次事件就关闭 POST 响应（Streamable HTTP 的常见实现）→ 无影响；
 *   - 服务器保持 SSE 长连接不关 → 请求会一直挂到超时。
 * 因此这里显式设置 readTimeout，并由 mcpClient 在超时文案里说明原因；网页端完全不走这条路。
 */

import { Capacitor, CapacitorHttp } from '@capacitor/core';
import type { McpReachabilityVerdict } from './mcpFailureHint';

type CapacitorHttpResponse = {
    status?: number;
    headers?: Record<string, string | string[] | null | undefined>;
    data?: unknown;
    url?: string;
    error?: string;
};

export interface NativeMcpFetchOptions {
    connectTimeoutMs?: number;
    readTimeoutMs?: number;
}

/** Capacitor 原生壳（Android / iOS）里为 true；浏览器与 vitest 的 node 环境为 false。 */
export const isNativeMcpRuntime = (): boolean => {
    try { return !!Capacitor?.isNativePlatform?.(); } catch { return false; }
};

/** 把原生桥抛出来的各种形态（Error / {error} / 字符串 / 对象）压成一句能看的话。 */
const describeNativeError = (e: any): string => {
    if (!e) return 'unknown error';
    if (typeof e === 'string') return e;
    if (typeof e?.message === 'string' && e.message) return e.message;
    if (typeof e?.error === 'string' && e.error) return e.error;
    try {
        const text = JSON.stringify(e);
        return text && text !== '{}' ? text : String(e);
    } catch {
        return String(e);
    }
};

/** CapacitorHttp 是核心插件，但个别壳里没注册；没注册就别硬走原生，退回普通 fetch。 */
export const isCapacitorHttpAvailable = (): boolean => {
    try { return !!Capacitor?.isPluginAvailable?.('CapacitorHttp'); } catch { return false; }
};

const toHeaderRecord = (init?: HeadersInit): Record<string, string> => {
    const out: Record<string, string> = {};
    new Headers(init).forEach((value, name) => { out[name] = value; });
    return out;
};

const toResponseHeaders = (raw?: CapacitorHttpResponse['headers']): Headers => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(raw || {})) {
        if (Array.isArray(value)) {
            for (const item of value) headers.append(name, String(item));
        } else if (value !== null && value !== undefined) {
            headers.set(name, String(value));
        }
    }
    return headers;
};

const readReplyText = (reply: CapacitorHttpResponse, status: number): string | null => {
    if (status === 204 || status === 205 || status === 304) return null;
    const data = reply?.data;
    if (typeof data === 'string') return data;
    if (data === null || data === undefined) return '';
    try { return JSON.stringify(data); } catch { return String(data); }
};

const abortError = (signal: AbortSignal): unknown => (
    signal.reason ?? new DOMException('Aborted', 'AbortError')
);

/**
 * 造一个和 fetch 同形的函数：core 里的 postCore 只用到 status / headers.get / text()，
 * 所以把 CapacitorHttp 的 {status, headers, data} 装进标准 Response 即可复用整条解析链路
 * （包括 text/event-stream 的缓冲解析——正文已经是完整文本）。
 */
export const createNativeMcpFetch = (opts: NativeMcpFetchOptions = {}): typeof fetch => {
    const connectTimeoutMs = opts.connectTimeoutMs ?? 15_000;
    // 默认比 mcpFireCore 的 60s 请求超时多一点，让「超时」统一由 core 的 AbortController 报，
    // 文案也只有一处（原生通道缓冲 SSE 长连接的情况会走到这里）。
    const readTimeoutMs = opts.readTimeoutMs ?? 90_000;

    return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string'
            ? input
            : input instanceof URL ? input.toString() : input.url;
        const signal = init?.signal ?? undefined;
        if (signal?.aborted) throw abortError(signal);

        const rawBody = typeof init?.body === 'string' ? init.body : undefined;
        // 与 utils/androidModelHttp 的既有做法一致：把 JSON 字符串还原成对象交给桥，
        // 桥会带 Content-Type: application/json 原样发出；非 JSON 正文保持字符串。
        let data: unknown;
        if (rawBody !== undefined) {
            try { data = JSON.parse(rawBody); } catch { data = rawBody; }
        }

        if (!isCapacitorHttpAvailable()) {
            // 插件没注册时保持原来的 fetch 行为，至少网页链路还能用。
            console.warn('[mcp-native] CapacitorHttp 不可用，回退到 fetch');
            return fetch(input, init);
        }

        let onAbort: (() => void) | undefined;
        try {
            const pending = CapacitorHttp.request({
                url,
                method: (init?.method || 'POST').toUpperCase(),
                headers: toHeaderRecord(init?.headers),
                ...(data !== undefined ? { data } : {}),
                responseType: 'text',
                connectTimeout: connectTimeoutMs,
                readTimeout: readTimeoutMs,
            }) as Promise<CapacitorHttpResponse>;

            const reply = signal
                ? await Promise.race([
                    pending,
                    new Promise<never>((_, reject) => {
                        onAbort = () => reject(abortError(signal));
                        signal.addEventListener('abort', onAbort, { once: true });
                        if (signal.aborted) onAbort();
                    }),
                ])
                : await pending;

            const status = Number(reply?.status);
            // 原生层连接层失败时可能回 0 / -1；抛成 fetch 的 TypeError，让 core 走同一条
            // 「MCP 请求失败 + hint」分支，而不是被当成一个合法的异常 HTTP 状态码。
            if (!Number.isFinite(status) || status < 200 || status > 599) {
                throw new TypeError(reply?.error || 'Failed to fetch');
            }
            return new Response(readReplyText(reply, status), {
                status,
                headers: toResponseHeaders(reply?.headers),
            });
        } catch (e) {
            const detail = describeNativeError(e);
            console.warn('[mcp-native] CapacitorHttp 请求失败', url, detail, e);
            throw new TypeError(`native-http: ${detail}`);
        } finally {
            if (onAbort) signal?.removeEventListener('abort', onAbort);
        }
    };
};

/**
 * 连通性复检：用原生通道 GET 目标的 origin 根路径。
 * 只回答「这个端口上有没有服务在听」——不做 CORS、不带鉴权、不碰 MCP 端点本身。
 * 返回 reachable（拿到了任何 HTTP 响应）/ timeout / unreachable。
 */
export const probeMcpNativeReachability = async (
    url: string,
    opts: { timeoutMs?: number } = {},
): Promise<McpReachabilityVerdict> => {
    let origin = '';
    try {
        const parsed = new URL(url);
        if (!parsed.origin || parsed.origin === 'null') return 'skipped';
        origin = parsed.origin;
    } catch {
        return 'skipped';
    }
    const timeoutMs = opts.timeoutMs ?? 4000;
    try {
        const reply = await CapacitorHttp.request({
            url: `${origin}/`,
            method: 'GET',
            headers: {},
            responseType: 'text',
            connectTimeout: timeoutMs,
            readTimeout: timeoutMs,
        }) as CapacitorHttpResponse;
        const status = Number(reply?.status);
        if (!Number.isFinite(status) || status < 100) {
            return /timeout|timed out|超时/i.test(String(reply?.error || '')) ? 'timeout' : 'unreachable';
        }
        return 'reachable';
    } catch (e: any) {
        return /timeout|timed out|超时/i.test(String(e?.message || e)) ? 'timeout' : 'unreachable';
    }
};
