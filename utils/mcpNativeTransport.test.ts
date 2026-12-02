import { afterEach, describe, expect, it, vi } from 'vitest';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
const isNativePlatform = vi.hoisted(() => vi.fn(() => false));

vi.mock('@capacitor/core', () => ({
    Capacitor: { isNativePlatform },
    CapacitorHttp: { request: (...args: unknown[]) => request(...args) },
}));

import {
    createNativeMcpFetch,
    isNativeMcpRuntime,
    probeMcpNativeReachability,
} from './mcpNativeTransport';
import { createMcpSessionState, discoverMcpToolsCore } from './mcpFireCore';

afterEach(() => {
    request.mockReset();
    isNativePlatform.mockReset();
    isNativePlatform.mockReturnValue(false);
});

const jsonReply = (body: unknown, status = 200, headers: Record<string, string> = {}) => ({
    status,
    headers: { 'content-type': 'application/json', ...headers },
    data: body,
});

describe('isNativeMcpRuntime', () => {
    it('跟随 Capacitor.isNativePlatform()，异常时当作网页环境', () => {
        expect(isNativeMcpRuntime()).toBe(false);
        isNativePlatform.mockReturnValue(true);
        expect(isNativeMcpRuntime()).toBe(true);
        isNativePlatform.mockImplementation(() => { throw new Error('boom'); });
        expect(isNativeMcpRuntime()).toBe(false);
    });
});

describe('createNativeMcpFetch', () => {
    it('JSON 请求体还原成对象交给原生桥，响应装回标准 Response', async () => {
        request.mockResolvedValue(jsonReply({ jsonrpc: '2.0', id: 1, result: { ok: true } }, 200, {
            'Mcp-Session-Id': 'sid-1',
        }));

        const nativeFetch = createNativeMcpFetch();
        const resp = await nativeFetch('http://127.0.0.1:18217/serein/mcp', {
            method: 'post',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        });

        expect(request).toHaveBeenCalledTimes(1);
        const sent = request.mock.calls[0][0] as any;
        expect(sent.url).toBe('http://127.0.0.1:18217/serein/mcp');
        expect(sent.method).toBe('POST');
        expect(sent.data).toEqual({ jsonrpc: '2.0', id: 1, method: 'ping' });
        expect(new Headers(sent.headers).get('authorization')).toBe('Bearer t');
        expect(sent.responseType).toBe('text');

        expect(resp.status).toBe(200);
        expect(resp.headers.get('mcp-session-id')).toBe('sid-1');
        expect(await resp.json()).toMatchObject({ result: { ok: true } });
    });

    it('text/event-stream 正文原样保留，仍能被 SSE 解析链路读到', async () => {
        const sse = 'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"tools":[]}}\n\n';
        request.mockResolvedValue({ status: 200, headers: { 'content-type': 'text/event-stream' }, data: sse });

        const resp = await createNativeMcpFetch()('http://127.0.0.1:1/mcp', { method: 'POST', body: '{}' });

        expect(resp.headers.get('content-type')).toBe('text/event-stream');
        expect(await resp.text()).toBe(sse);
    });

    it('原生层连接失败（status 0）抛 TypeError，走 core 的统一失败分支', async () => {
        request.mockResolvedValue({ status: 0, error: 'Failed to connect' });
        await expect(createNativeMcpFetch()('http://127.0.0.1:1/mcp', { method: 'POST' }))
            .rejects.toThrow(TypeError);
    });

    it('外部 abort 立刻结束等待，不用等原生请求返回', async () => {
        request.mockImplementation(() => new Promise(() => { /* 永远不返回 */ }));
        const controller = new AbortController();
        const pending = createNativeMcpFetch()('http://127.0.0.1:1/mcp', {
            method: 'POST',
            signal: controller.signal,
        });
        controller.abort();
        await expect(pending).rejects.toThrow(/abort/i);
    });

    it('204 没有正文', async () => {
        request.mockResolvedValue({ status: 204, headers: {} });
        const resp = await createNativeMcpFetch()('http://127.0.0.1:1/mcp', { method: 'POST' });
        expect(await resp.text()).toBe('');
    });
});

describe('probeMcpNativeReachability', () => {
    it('拿到任何 HTTP 状态就算 reachable（不看 CORS、不带鉴权）', async () => {
        request.mockResolvedValue({ status: 404, headers: {} });
        await expect(probeMcpNativeReachability('http://127.0.0.1:18217/serein/mcp')).resolves.toBe('reachable');
        const sent = request.mock.calls[0][0] as any;
        expect(sent.url).toBe('http://127.0.0.1:18217/');
        expect(sent.method).toBe('GET');
        expect(sent.headers).toEqual({});
    });

    it('status < 100 视为 unreachable，超时错误文案归为 timeout', async () => {
        request.mockResolvedValue({ status: -1, error: 'connection refused' });
        await expect(probeMcpNativeReachability('http://127.0.0.1:8809/mcp')).resolves.toBe('unreachable');

        request.mockResolvedValue({ status: 0, error: 'request timed out' });
        await expect(probeMcpNativeReachability('http://127.0.0.1:8809/mcp')).resolves.toBe('timeout');

        request.mockRejectedValue(new Error('timeout'));
        await expect(probeMcpNativeReachability('http://127.0.0.1:8809/mcp')).resolves.toBe('timeout');

        request.mockRejectedValue(new Error('ECONNREFUSED'));
        await expect(probeMcpNativeReachability('http://127.0.0.1:8809/mcp')).resolves.toBe('unreachable');
    });

    it('URL 不合法时不做探测', async () => {
        await expect(probeMcpNativeReachability('not a url')).resolves.toBe('skipped');
        expect(request).not.toHaveBeenCalled();
    });
});

describe('mcpFireCore 传输层接线', () => {
    it('target.fetchImpl 接管请求，网页默认 fetch 不受影响', async () => {
        const calls: Array<{ method: string; url: string }> = [];
        const fetchImpl = vi.fn(async (url: any, init?: any) => {
            const body = JSON.parse(String(init?.body || '{}'));
            calls.push({ method: body.method, url: String(url) });
            if (body.method === 'initialize') {
                return new Response(JSON.stringify({
                    jsonrpc: '2.0', id: body.id,
                    result: { protocolVersion: '2025-06-18', serverInfo: { name: 'Nudge' } },
                }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
            return new Response(JSON.stringify({
                jsonrpc: '2.0', id: body.id,
                result: { tools: [{ name: 'nudge_ping', inputSchema: { type: 'object' } }] },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
        }) as unknown as typeof fetch;

        const tools = await discoverMcpToolsCore(
            { url: 'http://127.0.0.1:8809/mcp', headers: () => ({}), fetchImpl },
            createMcpSessionState(),
            5_000,
        );

        expect(tools.map(t => t.name)).toEqual(['nudge_ping']);
        expect(calls.map(c => c.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
        expect(calls.every(c => c.url === 'http://127.0.0.1:8809/mcp')).toBe(true);
    });

    it('异步 fetchErrorHint 的结论会进报错文案', async () => {
        const fetchImpl = vi.fn(async () => { throw new TypeError('Failed to fetch'); }) as unknown as typeof fetch;
        await expect(discoverMcpToolsCore(
            {
                url: 'http://127.0.0.1:8809/mcp',
                headers: () => ({}),
                fetchImpl,
                fetchErrorHint: async () => '复检结论：端口不通',
            },
            createMcpSessionState(),
            5_000,
        )).rejects.toThrow('MCP 请求失败: Failed to fetch。复检结论：端口不通');
    });

    it('timeoutHint 解释原生通道为什么会卡到超时', async () => {
        // 模拟忽略了 signal、挂住不返回的传输实现：core 的 AbortController 触发后应立刻报超时。
        const fetchImpl = vi.fn((_url: any, init?: any) => new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        })) as unknown as typeof fetch;
        await expect(discoverMcpToolsCore(
            {
                url: 'http://127.0.0.1:8809/mcp',
                headers: () => ({}),
                fetchImpl,
                timeoutHint: '原生通道要等响应结束',
            },
            createMcpSessionState(),
            50,
        )).rejects.toThrow('原生通道要等响应结束');
    });
});
