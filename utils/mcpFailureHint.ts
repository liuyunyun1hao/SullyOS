/**
 * MCP 连接失败时追加在报错后面的那句排查提示。
 *
 * 为什么单开一份：同一句 `Failed to fetch` 在三种场景里含义完全不同——
 *  1. 网页版直连：浏览器 CORS（服务器没给 `Access-Control-Allow-Origin`）；
 *  2. App 内置版直连：请求走原生 HTTP 通道，根本不该再撞 CORS，失败更可能是
 *     服务没在手机上跑 / 被系统冻结 / 端口不对，或者服务端按 Origin 白名单挡了；
 *  3. 配了代理：问题在代理本身（地址、密钥、转发规则）。
 * 一句「很可能是浏览器 CORS 限制」会把 2 的用户全带偏，所以这里按环境 + 连通性复检
 * 分支给话术。纯函数，探测结论由调用方（mcpClient）跑出来再传进来，方便单测。
 */

/** 与 networkFailureDiagnosis 的 ReachabilityVerdict 同义，只取 MCP 这边用得到的几种。 */
export type McpReachabilityVerdict = 'reachable' | 'unreachable' | 'timeout' | 'skipped' | 'cooldown';

export interface McpFailureHintInput {
    /** Capacitor.isNativePlatform()：打包后的 App 内置 WebView。 */
    native: boolean;
    /** 配了代理就只看代理，不再谈 CORS / 端口。 */
    proxyUrl?: string;
    /** window.location.origin，原生包里通常是 https://localhost。 */
    origin?: string;
    /** 连通性复检结论；没做（网页版）时留空。 */
    verdict?: McpReachabilityVerdict;
    /** 给用户看的目标，host[:port]，不带路径和凭据。 */
    target?: string;
}

const PROXY_HINT = '请检查代理 URL 是否可访问、代理密钥是否正确。';

const WEB_CORS_HINT = '很可能是浏览器 CORS 限制。请在这个服务器的「代理 URL」里配置代理（本地 node scripts/mcp-proxy.mjs 或自部署 worker/mcp-proxy）。';

/** 手机自己这个事实要反复讲：这是打包版里最常见的误判（以为在连电脑上的服务）。 */
export const MCP_NATIVE_LOOPBACK_NOTE = 'App 内置版里的 127.0.0.1 指手机自身，不是电脑。';

const normalizeTarget = (target?: string): string => (target || '').trim() || '这个地址';

/** 复检结论 → 一句人话，供提示拼接；cooldown/skipped 没有结论，返回空串。 */
export const describeMcpReachability = (verdict?: McpReachabilityVerdict): string => {
    switch (verdict) {
        case 'unreachable':
            return '刚才的连通性复检也连不上：服务没在这个设备上运行、进程被系统冻结，或者端口填错了。';
        case 'timeout':
            return '刚才的连通性复检超时：连接挂住不返回，多半是服务卡死或被系统冻结。';
        case 'reachable':
            return '刚才的连通性复检能连到这个端口，说明服务在跑，问题出在请求本身被拦下。';
        default:
            return '';
    }
};

/**
 * 拼最终的 hint（不带前导「MCP 请求失败: xxx。」，那部分由 mcpFireCore 负责）。
 * 优先级：代理 > 原生 > 网页；原生里再按复检结论细分，reached 时把 Origin 白名单
 * 摆在第一位（Serein 就是这一类），代理降级成次选。
 */
export const buildMcpFetchErrorHint = (input: McpFailureHintInput): string => {
    const { native, proxyUrl, origin, verdict } = input;
    const target = normalizeTarget(input.target);

    if ((proxyUrl || '').trim()) return PROXY_HINT;

    if (native) {
        const pageOrigin = (origin || '').trim() || 'https://localhost';
        if (verdict === 'unreachable' || verdict === 'timeout') {
            return `${MCP_NATIVE_LOOPBACK_NOTE}现在连 ${target} 都${verdict === 'timeout' ? '超时' : '不通'}：`
                + '服务没在这个手机上运行、对应 App 被系统冻结（去系统设置关掉它的电池优化），或者端口填错了。'
                + '先把服务拉到前台再重试。';
        }
        if (verdict === 'reachable') {
            return `${MCP_NATIVE_LOOPBACK_NOTE}端口能连上，但请求被拒绝了：打包后页面 Origin 是 ${pageOrigin}，`
                + '服务端若按 Origin 白名单校验（例如 Serein 的 SEREIN_ALLOWED_ORIGINS），'
                + `要把 ${pageOrigin} 加进白名单并重启服务。仍然失败再考虑在「代理 URL」里配代理。`;
        }
        // 没拿到复检结论（冷却/跳过）时也得把两条主线索说全，不能退回 CORS 话术。
        return `${MCP_NATIVE_LOOPBACK_NOTE}先确认服务在手机上运行、没被电池优化冻结、端口正确；`
            + `若服务端按 Origin 白名单校验，需要允许 ${pageOrigin}。`
            + `仍不通时可在「代理 URL」里配置代理。${describeMcpReachability(verdict)}`;
    }

    // 网页版：直连失败先谈 CORS（保持原有主结论），复检明确不通时再改口指向服务/端口。
    if (verdict === 'unreachable' || verdict === 'timeout') {
        return `连 ${target} 都${verdict === 'timeout' ? '超时' : '不通'}：服务没启动、端口不对，`
            + '或者这个 127.0.0.1 并不在你以为的那台机器上（浏览器里的 127.0.0.1 指运行浏览器的这台设备）。'
            + '确认服务能访问后，如果仍然失败，再按 CORS 处理：在「代理 URL」里配置代理。';
    }
    return WEB_CORS_HINT;
};

/** 从 URL 里取 host[:port] 给文案用；解析失败就退回原串（截断，避免把 token 带进界面）。 */
export const describeMcpTarget = (url: string): string => {
    try {
        const parsed = new URL(url);
        return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    } catch {
        return (url || '').slice(0, 80);
    }
};
