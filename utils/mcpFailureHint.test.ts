import { describe, expect, it } from 'vitest';
import {
    buildMcpFetchErrorHint,
    describeMcpReachability,
    describeMcpTarget,
    MCP_NATIVE_LOOPBACK_NOTE,
} from './mcpFailureHint';

const native = (over: Partial<Parameters<typeof buildMcpFetchErrorHint>[0]> = {}) => buildMcpFetchErrorHint({
    native: true,
    origin: 'https://localhost',
    target: '127.0.0.1:8809',
    ...over,
});

describe('buildMcpFetchErrorHint / 网页版', () => {
    it('直连失败仍是原来的 CORS 主结论（行为零变化）', () => {
        const hint = buildMcpFetchErrorHint({ native: false, target: '127.0.0.1:18217' });
        expect(hint).toBe('很可能是浏览器 CORS 限制。请在这个服务器的「代理 URL」里配置代理（本地 node scripts/mcp-proxy.mjs 或自部署 worker/mcp-proxy）。');
    });

    it('配了代理就只谈代理', () => {
        expect(buildMcpFetchErrorHint({ native: false, proxyUrl: 'http://localhost:18061' }))
            .toBe('请检查代理 URL 是否可访问、代理密钥是否正确。');
    });

    it('复检明确不通时不再冤枉 CORS，指向服务/端口/机器', () => {
        const hint = buildMcpFetchErrorHint({ native: false, target: '127.0.0.1:8809', verdict: 'unreachable' });
        expect(hint).toContain('连 127.0.0.1:8809 都不通');
        expect(hint).toContain('服务没启动、端口不对');
        expect(hint.includes('很可能是浏览器 CORS 限制')).toBe(false);
        expect(hint).toContain('代理');
    });
});

describe('buildMcpFetchErrorHint / App 内置版', () => {
    it('先讲清 127.0.0.1 指手机自身', () => {
        expect(native({ verdict: 'reachable' })).toContain(MCP_NATIVE_LOOPBACK_NOTE);
        expect(native({ verdict: 'unreachable' })).toContain(MCP_NATIVE_LOOPBACK_NOTE);
        expect(native()).toContain(MCP_NATIVE_LOOPBACK_NOTE);
    });

    it('reachable：指向 Origin 白名单（Serein 场景），代理降级为次选', () => {
        const hint = native({ verdict: 'reachable' });
        expect(hint).toContain('端口能连上');
        expect(hint).toContain('https://localhost');
        expect(hint).toContain('SEREIN_ALLOWED_ORIGINS');
        expect(hint).toContain('再考虑在「代理 URL」里配代理');
        expect(hint.includes('很可能是浏览器 CORS 限制')).toBe(false);
    });

    it('unreachable：指向服务没跑 / 被冻结 / 端口错，绝不提 CORS', () => {
        const hint = native({ verdict: 'unreachable' });
        expect(hint).toContain('服务没在这个手机上运行');
        expect(hint).toContain('电池优化');
        expect(hint).toContain('端口填错');
        expect(hint.includes('CORS')).toBe(false);
    });

    it('timeout：说清是超时而不是不通', () => {
        expect(native({ verdict: 'timeout' })).toContain('超时');
    });

    it('没有复检结论时也给全两条主线索，不退化成 CORS 话术', () => {
        const hint = native({ verdict: 'cooldown' });
        expect(hint).toContain('https://localhost');
        expect(hint).toContain('代理');
        expect(hint.includes('浏览器 CORS')).toBe(false);
    });

    it('配了代理优先谈代理（不再探测服务器）', () => {
        expect(native({ proxyUrl: 'http://localhost:18061', verdict: 'unreachable' }))
            .toBe('请检查代理 URL 是否可访问、代理密钥是否正确。');
    });

    it('origin 缺失时退回 https://localhost', () => {
        expect(native({ origin: '', verdict: 'reachable' })).toContain('https://localhost');
    });
});

describe('辅助函数', () => {
    it('describeMcpReachability 只对明确结论给话', () => {
        expect(describeMcpReachability('unreachable')).toContain('连不上');
        expect(describeMcpReachability('timeout')).toContain('超时');
        expect(describeMcpReachability('reachable')).toContain('能连到这个端口');
        expect(describeMcpReachability('skipped')).toBe('');
        expect(describeMcpReachability(undefined)).toBe('');
    });

    it('describeMcpTarget 只露 host[:port]', () => {
        expect(describeMcpTarget('http://127.0.0.1:18217/serein/mcp')).toBe('127.0.0.1:18217');
        expect(describeMcpTarget('http://127.0.0.1/mcp')).toBe('127.0.0.1');
        expect(describeMcpTarget('不是 URL')).toBe('不是 URL');
        expect(describeMcpTarget('')).toBe('');
    });
});
