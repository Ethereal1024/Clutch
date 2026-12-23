// Standalone check for llm-proxy.js: where the model endpoint and key come from,
// and how a request path joins an upstream.
// Run: node tests/llm-proxy.test.js
//
// /v1/... requests must land on ANY OpenAI-compatible upstream, including ones
// that carry their own path (e.g. Zhipu /api/paas/v4). The calls themselves are
// made by this process (llm-client); there is no proxy and no reverse forward.

"use strict";

const os = require("os");
const path = require("path");
const fs = require("fs");
const {
  joinUpstream,
  getUpstream,
  getApiKey,
  resolveProxyForUrl,
  parseProxyRules,
  createProxyAgent,
} = require("../ui/llm-proxy");
const { check, summary } = require("./harness");

// 1. deepseek-style upstream without a path: /v1 is stripped, URL is correct
check(
  joinUpstream("https://api.deepseek.com", "/v1/chat/completions") ===
    "https://api.deepseek.com/chat/completions",
  "deepseek root upstream joins cleanly"
);

// 2. zhipu upstream WITH a path: no /v1/... double-up (the original bug)
check(
  joinUpstream("https://open.bigmodel.cn/api/paas/v4", "/v1/chat/completions") ===
    "https://open.bigmodel.cn/api/paas/v4/chat/completions",
  "zhipu path upstream joins without doubling"
);

// 3. openai/ollama upstream ending in /v1: keeps its own /v1
check(
  joinUpstream("https://api.openai.com/v1", "/v1/chat/completions") ===
    "https://api.openai.com/v1/chat/completions",
  "upstream ending in /v1 keeps its segment"
);

// 4. non-/v1 request paths (e.g. /models) pass through untouched
check(
  joinUpstream("https://open.bigmodel.cn/api/paas/v4", "/models") ===
    "https://open.bigmodel.cn/api/paas/v4/models",
  "non-v1 path appended to upstream"
);

// 4b. both wire protocols the client can be configured for join the same way
check(
  joinUpstream("https://open.bigmodel.cn/api/paas/v4", "/v1/responses") ===
    "https://open.bigmodel.cn/api/paas/v4/responses",
  "responses request joins the upstream the same way"
);

// 5. getUpstream(): env wins, then the settings file, then the deepseek default
const origEnv = process.env.CLUTCH_LLM_UPSTREAM;
delete process.env.CLUTCH_LLM_UPSTREAM;
// isolate from the real ~/.clutch/settings.json for the whole section
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clutch-proxy-"));
const origHome = os.homedir;
os.homedir = () => tmp; // llm-proxy reads os.homedir()/.clutch/settings.json
try {
  check(getUpstream() === "https://api.deepseek.com", "no env/settings -> deepseek default (never hard-locked)");

  // a file that EXISTS and does not parse is NOT "nothing configured". Folding it
  // to the built-in default is what sent the user's requests to DeepSeek while
  // their own endpoint and key sat in bytes we had failed to read — and said
  // nothing. It is reported instead (the request fails with this message).
  const throwsWith = (fn, re, label) => {
    try {
      fn();
      check(false, label + " (no error thrown)");
    } catch (e) {
      check(re.test((e && e.message) || String(e)), label + " (" + ((e && e.message) || e) + ")");
    }
  };

  try {
    fs.mkdirSync(path.join(tmp, ".clutch"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".clutch", "settings.json"), JSON.stringify({ base_url: "https://open.bigmodel.cn/api/coding/paas/v4" }));
    check(getUpstream() === "https://open.bigmodel.cn/api/coding/paas/v4", "flat settings base_url overrides the deepseek default");

    // legacy profile map: the ACTIVE profile decides the upstream (and key)
    fs.writeFileSync(
      path.join(tmp, ".clutch", "settings.json"),
      JSON.stringify({
        profiles: {
          deepseek: { base_url: "https://api.deepseek.com", model: "deepseek-v4-flash", api_key: "sk-ds" },
          "zhipu-53": { base_url: "https://open.bigmodel.cn/api/paas/v4", model: "glm-5.3", api_key: "sk-zp" },
        },
        active: "zhipu-53",
      })
    );
    check(
      getUpstream() === "https://open.bigmodel.cn/api/paas/v4",
      "profiles: active profile's base_url is the upstream",
    );
    check(getApiKey() === "sk-zp", "profiles: active profile's api_key is used");
    fs.writeFileSync(
      path.join(tmp, ".clutch", "settings.json"),
      JSON.stringify({
        profiles: {
          deepseek: { base_url: "https://api.deepseek.com", model: "deepseek-v4-flash", api_key: "sk-ds" },
          "zhipu-53": { base_url: "https://open.bigmodel.cn/api/paas/v4", model: "glm-5.3", api_key: "sk-zp" },
        },
        active: "deepseek",
      })
    );
    check(getUpstream() === "https://api.deepseek.com", "profiles: switching active follows the switch");
    check(getApiKey() === "sk-ds", "profiles: switching active swaps the key");

    // corrupt bytes: reported, and the built-in default is NOT substituted
    fs.writeFileSync(path.join(tmp, ".clutch", "settings.json"), "{not json");
    throwsWith(() => getUpstream(), /cannot be read/, "corrupt settings file is reported, not defaulted");
    throwsWith(() => getApiKey(), /cannot be read/, "…and the key read reports it too");
    check(
      fs.readFileSync(path.join(tmp, ".clutch", "settings.json"), "utf-8") === "{not json",
      "…and the bytes are left where the user can fix them",
    );

    // a legacy map whose `active` name has no profile behind it: same answer
    fs.writeFileSync(path.join(tmp, ".clutch", "settings.json"), JSON.stringify({ profiles: {}, active: "gone" }));
    throwsWith(() => getUpstream(), /holds no such profile/, "an active profile that is absent is reported, not defaulted");

    // parses, but is not an endpoint object: the same "exists and is not
    // readable as settings" answer, not the built-in default
    fs.writeFileSync(path.join(tmp, ".clutch", "settings.json"), "[1,2,3]");
    throwsWith(() => getUpstream(), /does not hold a settings object/, "a wrong-shaped document is reported, not defaulted");

    // an EMPTY file is not corrupt: it is a machine nobody configured yet
    fs.writeFileSync(path.join(tmp, ".clutch", "settings.json"), "   ");
    check(getUpstream() === "https://api.deepseek.com", "a blank file is 'not configured yet', not a failure");
  } finally {
    os.homedir = origHome;
  }

  process.env.CLUTCH_LLM_UPSTREAM = "https://api.moonshot.cn/v1";
  check(getUpstream() === "https://api.moonshot.cn/v1", "CLUTCH_LLM_UPSTREAM env wins");
} finally {
  if (origEnv === undefined) delete process.env.CLUTCH_LLM_UPSTREAM;
  else process.env.CLUTCH_LLM_UPSTREAM = origEnv;
}

// 6. the proxy route: OS system proxy, explicit env/npmrc overrides, no_proxy
//    and loopback bypass. Pure resolution, injected inputs — no real network.
async function proxyChecks() {
  const direct = { env: {}, npmrc: null, systemProxy: null };

  // Chromium resolvProxy() rules -> a URL proxy-agent understands
  check(parseProxyRules("PROXY 127.0.0.1:7897") === "http://127.0.0.1:7897/", "a PROXY rule is an HTTP proxy URL");
  check(parseProxyRules("PROXY 127.0.0.1:7897; DIRECT") === "http://127.0.0.1:7897/", "the first usable rule in a fallback list wins");
  check(parseProxyRules("DIRECT") === null, "DIRECT is a direct connection");
  check(parseProxyRules("DIRECT; PROXY 127.0.0.1:7897") === null, "DIRECT first stops the fallback list");
  check(parseProxyRules("SOCKS5 127.0.0.1:1080") === "socks5h://127.0.0.1:1080", "SOCKS5 sends DNS to the proxy too (socks5h)");
  check(parseProxyRules("HTTPS proxy.local:8443") === "https://proxy.local:8443/", "an HTTPS proxy keeps its TLS scheme");
  check(parseProxyRules("QUIC relay:443; PROXY 127.0.0.1:7897") === "http://127.0.0.1:7897/", "an unsupported rule is skipped");
  check(parseProxyRules("") === null && parseProxyRules(null) === null, "no rule is a direct connection");

  check(
    (await resolveProxyForUrl("https://api.deepseek.com/chat/completions", {
      env: { https_proxy: "http://127.0.0.1:7897" },
      npmrc: null,
      systemProxy: null,
    })) === "http://127.0.0.1:7897/",
    "https_proxy is honoured"
  );
  check(
    (await resolveProxyForUrl("https://api.deepseek.com/chat/completions", {
      env: { https_proxy: "127.0.0.1:7897" },
      npmrc: null,
      systemProxy: null,
    })) === "http://127.0.0.1:7897/",
    "a scheme-less proxy value is an HTTP proxy"
  );
  check(
    (await resolveProxyForUrl("https://api.deepseek.com/chat/completions", {
      env: { all_proxy: "socks5://127.0.0.1:1080" },
      npmrc: null,
      systemProxy: null,
    })) === "socks5://127.0.0.1:1080",
    "all_proxy is the fallback when https_proxy is absent"
  );
  check(
    (await resolveProxyForUrl("http://127.0.0.1:9999/v1", {
      env: { https_proxy: "http://127.0.0.1:7897" },
      npmrc: null,
      systemProxy: null,
    })) === null,
    "loopback is never proxied"
  );
  check(
    (await resolveProxyForUrl("https://api.test/v1", {
      env: { https_proxy: "http://p:8080", no_proxy: "api.test, .internal, other:444" },
      npmrc: null,
      systemProxy: null,
    })) === null,
    "no_proxy excludes an exact host"
  );
  check(
    (await resolveProxyForUrl("https://sub.api.test/v1", {
      env: { https_proxy: "http://p:8080", no_proxy: "api.test" },
      npmrc: null,
      systemProxy: null,
    })) === null,
    "no_proxy excludes subdomains of a suffix"
  );
  check(
    (await resolveProxyForUrl("https://x.internal/v1", {
      env: { https_proxy: "http://p:8080", no_proxy: ".internal" },
      npmrc: null,
      systemProxy: null,
    })) === null,
    "a leading-dot no_proxy suffix matches too"
  );
  check(
    (await resolveProxyForUrl("https://api.test/v1", {
      env: { https_proxy: "http://p:8080", no_proxy: "api.test:444" },
      npmrc: null,
      systemProxy: null,
    })) === "http://p:8080/",
    "a no_proxy entry with another port does not exclude the host"
  );
  check(
    (await resolveProxyForUrl("https://api.test/v1", {
      env: { https_proxy: "http://p:8080", no_proxy: "*" },
      npmrc: null,
      systemProxy: null,
    })) === null,
    "no_proxy='*' excludes everything"
  );
  check(
    (await resolveProxyForUrl("https://api.deepseek.com/v1", { env: {}, npmrc: "http://npm:1", systemProxy: null })) ===
      "http://npm:1/",
    "the ~/.npmrc proxy is the explicit fallback when env is empty"
  );
  check(
    (await resolveProxyForUrl("https://api.deepseek.com/v1", {
      env: { https_proxy: "http://env:2" },
      npmrc: "http://npm:1",
      systemProxy: null,
    })) === "http://env:2/",
    "environment variables win over ~/.npmrc"
  );

  // the OS proxy is what makes a GUI-launched app work with no env at all
  const seen = [];
  const systemProxy = async (url) => {
    seen.push(url);
    return "PROXY 127.0.0.1:7897; DIRECT";
  };
  check(
    (await resolveProxyForUrl("https://api.deepseek.com/chat/completions", { env: {}, npmrc: null, systemProxy })) ===
      "http://127.0.0.1:7897/",
    "with no explicit proxy, the OS/Chromium proxy is used automatically"
  );
  check(
    seen.length === 1 && seen[0] === "https://api.deepseek.com/chat/completions",
    "the OS resolver is asked about the exact target URL (so PAC and bypass rules are evaluated by Chromium)"
  );
  let systemAsked = 0;
  check(
    (await resolveProxyForUrl("https://api.deepseek.com/v1", {
      env: { https_proxy: "http://env:2" },
      npmrc: null,
      systemProxy: async () => ((systemAsked += 1), "PROXY 127.0.0.1:7897"),
    })) === "http://env:2/",
    "an explicit env proxy still wins over the OS setting"
  );
  check(systemAsked === 0, "…without even asking the OS resolver");
  check(
    (await resolveProxyForUrl("https://api.deepseek.com/v1", { env: {}, npmrc: null, systemProxy: async () => "DIRECT" })) ===
      null,
    "a system DIRECT answer is a direct connection"
  );
  check(
    (await resolveProxyForUrl("https://api.deepseek.com/v1", { ...direct, systemProxy: undefined })) === null,
    "outside Electron (this runner) the default system resolver is absent and direct is the fallback"
  );
  check(typeof createProxyAgent(async () => null) === "object", "proxy-agent produces a per-client agent when available");
}

proxyChecks()
  .then(() => {
    summary("llm-proxy");
  })
  .catch((e) => {
    console.error("FAIL:", e && (e.stack || e));
    process.exit(1);
  });
