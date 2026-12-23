// GENERATED FILE — do not edit; edit src/host/llm-proxy.ts and run `npm run build:host`.
// source sha256: adf0b3e42ddaae3fb5ed85777a1806a0543aaa7f1590fe5b8648860b8db5a670

"use strict";
// Where this machine's model endpoint and key come from, and how to reach them:
// the env first, then ~/.clutch/settings.json, then a built-in default. The
// model calls themselves are made in THIS process by llm-client (the OpenAI
// wire protocols, streamed back to the run), so nothing about a model crosses
// the tunnel and no far-side session is pointed at anything here. Honors the
// machine's OS proxy configuration, the explicit env/npmrc overrides, and the
// OS trust store.
Object.defineProperty(exports, "__esModule", { value: true });
const os = require("os");
const path = require("path");
const fs = require("fs");
// proxy-agent is ESM-only since v7, so only runtimes with require(esm) support
// (node >= 20.19, Electron >= 33) can load it synchronously. The Android shell
// runs embedded node 18, where this require throws ERR_REQUIRE_ESM — and an
// uncaught throw while embedded libnode is still loading modules exits the
// whole app (the "tap the apk and it dies" bug). Load it best-effort: where it
// is unavailable (the phone), createProxyAgent() returns undefined and upstream
// LLM requests connect directly — the normal case on a device.
let ProxyAgent = null;
try {
    ({ ProxyAgent } = require("proxy-agent"));
}
catch (e) {
    if (!e || e.code !== "ERR_REQUIRE_ESM")
        throw e;
}
// Read ~/.clutch/settings.json; legacy {profiles, active} maps resolve to the
// active profile. A MISSING file is "nothing configured" and the built-in
// endpoint below is then the honest answer. A file that EXISTS and does not
// parse is not: the user's own endpoint and key are in those bytes, and
// answering {} for them sent their requests to the built-in provider without a
// word. It throws instead, so the request fails with that message (the
// handler's catch answers 502).
function readSettingsFile() {
    const p = path.join(os.homedir(), ".clutch", "settings.json");
    let raw;
    try {
        raw = fs.readFileSync(p, "utf-8");
    }
    catch (e) {
        if (e && e.code === "ENOENT")
            return {};
        throw e;
    }
    let d;
    // an empty file is "nothing configured yet", the same reading
    // ~/.clutch/settings-mirror gives it (the next ensure heals it): it parses as
    // nothing, so it is not bytes we failed to understand.
    if (!raw.trim())
        return {};
    try {
        d = JSON.parse(raw);
    }
    catch (e) {
        throw new Error(`~/.clutch/settings.json cannot be read (${e && e.message}); fix or delete that file`);
    }
    // parses, but is not an endpoint object (an array, a number, a string): the
    // same "exists and cannot be read as settings" case, just later. Reading it
    // as {} would send the user's requests to the built-in provider silently.
    if (!d || typeof d !== "object" || Array.isArray(d)) {
        throw new Error(`~/.clutch/settings.json does not hold a settings object; fix or delete that file`);
    }
    if (d.profiles) {
        const p2 = d.active ? d.profiles[d.active] : null;
        if (!p2) {
            throw new Error(`~/.clutch/settings.json names LLM profile "${d.active}" and holds no such profile; fix or delete that file`);
        }
        return p2;
    }
    return d || {};
}
// Upstream LLM endpoint: env first, then ~/.clutch/settings.json, then the
// DeepSeek default — any OpenAI-compatible base URL works.
function getUpstream() {
    const e = process.env;
    if (e.CLUTCH_LLM_UPSTREAM)
        return e.CLUTCH_LLM_UPSTREAM;
    const d = readSettingsFile();
    if (d.base_url)
        return d.base_url;
    return "https://api.deepseek.com";
}
// Client API key: env first, then the settings file, so a UI-saved key is honored
function getApiKey() {
    const e = process.env;
    if (e.CLUTCH_API_KEY)
        return e.CLUTCH_API_KEY;
    const d = readSettingsFile();
    if (d.api_key)
        return d.api_key;
    return "";
}
// ---- the proxy route ---------------------------------------------------------
//
// A model request is an ordinary outbound HTTPS connection, so it must follow
// the same route every other desktop app uses:
//
//   1. explicit environment variables (HTTPS_PROXY / HTTP_PROXY / ALL_PROXY),
//      with NO_PROXY honoured — a shell that starts the app may override the OS;
//   2. ~/.npmrc's proxy keys, the long-standing Node-tool convention;
//   3. the operating system's proxy configuration. Electron resolves it through
//      Chromium's stack (`session.resolveProxy`), which reads GNOME/KDE settings
//      on Linux, the WinINET/registry settings on Windows, SystemConfiguration
//      on macOS, and evaluates PAC/WPAD — exactly what Chrome and VS Code do.
//
// Loopback targets are never proxied. A request through a proxy sends the
// hostname to the proxy (HTTP CONNECT), so the proxy does its own DNS; a broken
// local resolver therefore cannot strand a proxied request.
//
// `proxy-agent` v8 takes a *resolver callback* (not a proxy URL): it calls it
// per connection, so a system proxy change is picked up on the next request
// without rebuilding the agent.
// Chromium proxy rule scheme -> URL scheme proxy-agent understands. SOCKS5h
// sends the hostname to the proxy too (remote DNS), matching Chromium's SOCKS.
const PROXY_SCHEMES = {
    PROXY: "http://",
    HTTP: "http://",
    HTTPS: "https://",
    SOCKS: "socks4://",
    SOCKS4: "socks4://",
    SOCKS5: "socks5h://",
};
function isLoopbackHost(hostname) {
    const h = String(hostname || "").toLowerCase();
    return h === "localhost" || h === "::1" || h === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(h);
}
// Normalize one proxy URL/authority. A scheme-less value ("127.0.0.1:7897",
// npm's common spelling) is an HTTP proxy, not a target-relative guess.
function normalizeProxyUrl(raw) {
    let s = String(raw == null ? "" : raw).trim();
    if (!s)
        return null;
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s))
        s = "http://" + s;
    try {
        const u = new URL(s);
        if (!u.hostname)
            return null;
        return u.href;
    }
    catch (e) {
        return null;
    }
}
// Does NO_PROXY exclude this host:port? The common spellings: "*", exact host,
// domain suffix ("example.com" and ".example.com" both match subdomains), and
// optional :port. IPv6 literal entries may be bracketed.
function noProxyMatches(hostname, port, noProxy) {
    const list = String(noProxy || "").trim();
    if (!list)
        return false;
    const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
    for (const raw of list.split(/[,\s]+/)) {
        let entry = raw.trim().toLowerCase();
        if (!entry)
            continue;
        if (entry === "*")
            return true;
        entry = entry.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
        let entryHost = entry;
        let entryPort = "";
        const bracketed = entry.match(/^\[([^\]]+)\](?::(\d+))?$/);
        if (bracketed) {
            entryHost = bracketed[1];
            entryPort = bracketed[2] || "";
        }
        else {
            const i = entry.lastIndexOf(":");
            if (i > 0 && entry.indexOf(":") === i && /^\d+$/.test(entry.slice(i + 1))) {
                entryHost = entry.slice(0, i);
                entryPort = entry.slice(i + 1);
            }
        }
        if (entryPort && entryPort !== String(port || ""))
            continue;
        entryHost = entryHost.replace(/^\./, "");
        if (!entryHost)
            continue;
        if (host === entryHost || host.endsWith("." + entryHost))
            return true;
    }
    return false;
}
function defaultPort(protocol) {
    return protocol === "https:" ? "443" : protocol === "http:" ? "80" : "";
}
// Explicit proxy from the process environment, in the same precedence the old
// implementation used (https_proxy first, then http_proxy, then all_proxy).
function envProxy(env) {
    for (const k of ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"]) {
        const v = env && env[k];
        if (typeof v === "string" && v.trim())
            return v.trim();
    }
    return "";
}
// The proxy line from ~/.npmrc, if any. Quoted values are unwrapped like npm
// itself does.
function npmrcProxy() {
    let text = "";
    try {
        text = fs.readFileSync(path.join(os.homedir(), ".npmrc"), "utf-8");
    }
    catch (e) {
        return "";
    }
    const m = text.match(/^\s*https?-proxy\s*=\s*(.+?)\s*$/m) || text.match(/^\s*proxy\s*=\s*(.+?)\s*$/m);
    if (!m)
        return "";
    let v = m[1].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1).trim();
    }
    return v;
}
// Chromium's resolveProxy() answer: "DIRECT", or an ordered fallback list such
// as "PROXY 127.0.0.1:7897; DIRECT". The first usable rule wins (DIRECT ends the
// search as "no proxy"); protocols proxy-agent cannot speak are skipped.
function parseProxyRules(rules) {
    const text = String(rules == null ? "" : rules).trim();
    if (!text)
        return null;
    for (const raw of text.split(";")) {
        const item = raw.trim();
        if (!item)
            continue;
        if (/^DIRECT$/i.test(item))
            return null;
        const m = item.match(/^([A-Za-z0-9+.-]+)\s+(.+)$/);
        if (!m)
            continue;
        const scheme = PROXY_SCHEMES[m[1].toUpperCase()];
        if (!scheme)
            continue;
        const proxy = normalizeProxyUrl(scheme + m[2].trim());
        if (proxy)
            return proxy;
    }
    return null;
}
// Electron's Chromium proxy resolver. Outside Electron (tests, scripts, the
// Android libnode host) there is no system resolver here and this answers null:
// explicit env/npmrc still work below.
async function electronSystemProxy(url) {
    if (!process.versions.electron)
        return null;
    let electron;
    try {
        electron = require("electron");
    }
    catch (e) {
        return null;
    }
    const app = electron && electron.app;
    if (!app || typeof app.isReady !== "function" || !app.isReady())
        return null;
    const ses = electron.session && electron.session.defaultSession;
    if (!ses || typeof ses.resolveProxy !== "function")
        return null;
    return await ses.resolveProxy(String(url));
}
// Resolve the proxy URL for one target URL, or null for a direct connection.
async function resolveProxyForUrl(input, opts = {}) {
    let target;
    try {
        target = new URL(String(input));
    }
    catch (e) {
        return null;
    }
    if (target.protocol !== "http:" && target.protocol !== "https:")
        return null;
    if (isLoopbackHost(target.hostname))
        return null;
    const env = opts.env === undefined ? process.env : opts.env;
    if (noProxyMatches(target.hostname, target.port || defaultPort(target.protocol), env.no_proxy || env.NO_PROXY)) {
        return null;
    }
    const explicit = envProxy(env) || (opts.npmrc === undefined ? npmrcProxy() : opts.npmrc || "");
    const normalized = normalizeProxyUrl(explicit);
    if (normalized)
        return normalized;
    const system = opts.systemProxy === undefined ? electronSystemProxy : opts.systemProxy;
    if (typeof system !== "function")
        return null;
    return parseProxyRules(await system(target.href));
}
// One agent per client/run whose resolver is asked per connection. Undefined
// means the runtime has no proxy-agent (embedded Node 18) and requests connect
// directly, exactly as before.
function createProxyAgent(resolveProxy) {
    if (!ProxyAgent)
        return undefined;
    const resolve = typeof resolveProxy === "function" ? resolveProxy : (url) => resolveProxyForUrl(url);
    return new ProxyAgent({
        getProxyForUrl: async (url) => (await resolve(url)) || undefined,
    });
}
// Build the upstream URL: strip the SDK's /v1, append the remainder to the
// upstream's own path (which may carry one, e.g. Zhipu /api/paas/v4) — not new
// URL(path, base), whose leading "/" would replace that path.
function joinUpstream(upstream, reqUrl) {
    const [rawPath, search = ""] = reqUrl.split("?");
    const rel = rawPath.replace(/^\/v1(?=\/|$)/, "").replace(/^\//, "");
    const u = new URL(upstream);
    u.pathname = (u.pathname.endsWith("/") ? u.pathname : u.pathname + "/") + rel;
    u.search = search ? "?" + search : "";
    return u.href;
}
module.exports = {
    joinUpstream,
    getUpstream,
    getApiKey,
    resolveProxyForUrl,
    parseProxyRules,
    createProxyAgent,
};
