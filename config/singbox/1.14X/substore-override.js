/**
 * Sub-Store 文件脚本操作：按需覆写 sing-box 配置（适用于 OpenWrt / 多设备复用同一份模板）
 *
 * 所有参数均可选，留空（""）或不填则不做任何修改，保持模板默认值。
 *
 * 支持的参数（可在 Sub-Store 脚本操作的「参数」表填写，或在脚本链接后用 #key=value&... 传入）：
 * - advertise_routes    : Tailscale 广播子网，多个 CIDR 用逗号分隔，如 192.168.1.0/24 或 192.168.1.0/24,10.0.0.0/24
 * - udp_dns             : 新增一个 UDP DNS 服务器（留空不添加），填 IP 或 IP:端口，如 192.168.1.1 或 192.168.1.1:5353
 * - udp_dns_tag         : 配合 udp_dns 使用，指定新增 UDP DNS 的 tag，默认 upstream
 * - cn_dns              : 替换国内 DNS 引用为指定 tag（如 upstream / ali），不修改原有 dns.servers
 * - from_dns            : 配合 cn_dns 使用，指定被替换的原 DNS tag，默认 dnspod
 * - hostname            : 覆盖 Tailscale endpoint 的 hostname（默认留空自动使用设备系统主机名）
 * - auth_key            : 填入 Tailscale endpoint 的 auth_key（避免将密钥写入公开仓库）
 * - advertise_exit_node : 设为 true 或 false，控制 Tailscale 是否广播为出口节点
 *
 * 注意：此脚本应放在 Sub-Store 文件操作列表里（建议位于节点填充脚本之后，也可单独使用）。
 */

function getStringArg(args, key) {
    if (!args || !(key in args)) return "";
    const raw = args[key];
    if (raw === undefined || raw === null || raw === false || raw === true) return "";
    const str = String(raw).trim();
    if (!str) return "";
    try {
        return decodeURIComponent(str).trim();
    } catch (_) {
        return str;
    }
}

function getBoolArg(args, key) {
    if (!args || !(key in args)) return null;
    const raw = args[key];
    if (raw === undefined || raw === null || raw === "") return null;
    if (typeof raw === "boolean") return raw;
    const str = String(raw).trim().toLowerCase();
    if (str === "true" || str === "1") return true;
    if (str === "false" || str === "0") return false;
    return null;
}

function replaceDnsRules(rules, fromTag, toTag) {
    if (!Array.isArray(rules)) return;
    for (const rule of rules) {
        if (!rule || typeof rule !== "object") continue;
        if (rule.server === fromTag) {
            rule.server = toTag;
        }
        if (Array.isArray(rule.rules)) {
            replaceDnsRules(rule.rules, fromTag, toTag);
        }
    }
}

function replaceDomainResolver(obj, field, fromTag, toTag) {
    if (!obj || typeof obj !== "object" || !(field in obj)) return;
    const val = obj[field];
    if (val === fromTag) {
        obj[field] = toTag;
    } else if (val && typeof val === "object" && val.server === fromTag) {
        val.server = toTag;
    }
}

function parseUdpDnsServer(raw, tag) {
    let host = raw.trim();
    let port = null;

    // 兼容 [IPv6]:port
    const bracketMatch = host.match(/^\[([^\]]+)\]:(\d+)$/);
    if (bracketMatch) {
        host = bracketMatch[1];
        port = Number(bracketMatch[2]);
    } else if (/^\[[^\]]+\]$/.test(host)) {
        host = host.slice(1, -1);
    } else {
        // 仅当只有一个冒号时视为 IPv4/域名:port，避免误拆纯 IPv6
        const firstColon = host.indexOf(":");
        const lastColon = host.lastIndexOf(":");
        if (firstColon > 0 && firstColon === lastColon) {
            const portPart = host.slice(lastColon + 1);
            if (/^\d+$/.test(portPart)) {
                host = host.slice(0, lastColon);
                port = Number(portPart);
            }
        }
    }

    const entry = {
        tag,
        type: "udp",
        server: host,
    };
    if (port !== null && port > 0 && port <= 65535 && port !== 53) {
        entry.server_port = port;
    }
    return entry;
}

function applyOverrides(content, args) {
    if (typeof content !== "string" || !content.trim()) {
        return content;
    }

    const advertiseRoutesRaw = getStringArg(args, "advertise_routes");
    const udpDnsRaw = getStringArg(args, "udp_dns");
    const udpDnsTag = getStringArg(args, "udp_dns_tag") || "upstream";
    const cnDns = getStringArg(args, "cn_dns");
    const fromDns = getStringArg(args, "from_dns") || "dnspod";
    const hostname = getStringArg(args, "hostname");
    const authKey = getStringArg(args, "auth_key");
    const advertiseExitNode = getBoolArg(args, "advertise_exit_node");

    const hasTailscaleChanges =
        Boolean(advertiseRoutesRaw) ||
        Boolean(hostname) ||
        Boolean(authKey) ||
        advertiseExitNode !== null;
    const hasUdpDns = Boolean(udpDnsRaw);
    const hasDnsChange = Boolean(cnDns) && cnDns !== fromDns;

    // 没有任何有效参数时直接原样返回
    if (!hasTailscaleChanges && !hasUdpDns && !hasDnsChange) {
        return content;
    }

    const config = JSON.parse(content);

    // 1. Tailscale endpoint 覆写（子网路由 / 主机名 / auth_key / 出口节点）
    if (hasTailscaleChanges && Array.isArray(config.endpoints)) {
        const routes = advertiseRoutesRaw
            ? Array.from(
                  new Set(
                      advertiseRoutesRaw
                          .split(/[,，\s]+/)
                          .map((s) => s.trim())
                          .filter(Boolean)
                  )
              )
            : [];

        for (const ep of config.endpoints) {
            if (!ep || ep.type !== "tailscale") continue;
            if (routes.length > 0) {
                ep.advertise_routes = routes;
            }
            if (hostname) {
                ep.hostname = hostname;
            }
            if (authKey) {
                ep.auth_key = authKey;
            }
            if (advertiseExitNode !== null) {
                ep.advertise_exit_node = advertiseExitNode;
            }
        }
    }

    // 2. 按需新增 UDP DNS 服务器（留空则不添加）
    if (hasUdpDns && config.dns && Array.isArray(config.dns.servers)) {
        const udpEntry = parseUdpDnsServer(udpDnsRaw, udpDnsTag);
        const existingIdx = config.dns.servers.findIndex((s) => s && s.tag === udpDnsTag);
        if (existingIdx >= 0) {
            config.dns.servers[existingIdx] = udpEntry;
        } else {
            config.dns.servers.push(udpEntry);
        }
    }

    // 3. 替换国内 DNS 引用 tag（仅改引用，不动原有 dns.servers）
    if (hasDnsChange) {
        if (config.dns && typeof config.dns === "object") {
            replaceDnsRules(config.dns.rules, fromDns, cnDns);
            if (config.dns.final === fromDns) {
                config.dns.final = cnDns;
            }
        }
        if (Array.isArray(config.outbounds)) {
            for (const ob of config.outbounds) {
                replaceDomainResolver(ob, "domain_resolver", fromDns, cnDns);
            }
        }
        if (Array.isArray(config.endpoints)) {
            for (const ep of config.endpoints) {
                replaceDomainResolver(ep, "domain_resolver", fromDns, cnDns);
            }
        }
        if (config.route && typeof config.route === "object") {
            replaceDomainResolver(config.route, "default_domain_resolver", fromDns, cnDns);
        }
    }

    return JSON.stringify(config, null, 4);
}

function mergeArgs(scriptArgs, urlOptions) {
    const merged = {};
    if (scriptArgs && typeof scriptArgs === "object") {
        for (const key of Object.keys(scriptArgs)) {
            merged[key] = scriptArgs[key];
        }
    }
    if (urlOptions && typeof urlOptions === "object") {
        for (const key of Object.keys(urlOptions)) {
            if (key.startsWith("_")) continue;
            const val = urlOptions[key];
            if (val !== undefined && val !== null && val !== "") {
                merged[key] = val;
            }
        }
    }
    return merged;
}

// Sub-Store Script Operator 入口：
// 对「文件」执行时，Sub-Store 传入的是 { $content, $files, $options, $file } 对象，
// 需要读取 $content（为空时回退 $files[0]），写回 input.$content 并返回 input。
function operator(input) {
    const args = mergeArgs(
        typeof $arguments !== "undefined" ? $arguments : undefined,
        typeof $options !== "undefined" ? $options : undefined
    );

    if (input && typeof input === "object" && ("$content" in input || "$files" in input)) {
        const raw =
            typeof input.$content === "string" && input.$content.trim()
                ? input.$content
                : Array.isArray(input.$files) && typeof input.$files[0] === "string"
                ? input.$files[0]
                : "";
        if (raw) {
            input.$content = applyOverrides(raw, args);
        }
        return input;
    }

    if (typeof input === "string") {
        return applyOverrides(input, args);
    }

    return input;
}
