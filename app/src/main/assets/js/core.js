(function (root) {
  "use strict";

  const android = root.AndroidBridge;
  const pending = new Map();
  let nextId = 0;

  if (android) {
    root.addEventListener("message", event => {
      if (typeof event.data !== "string") return;
      let result;
      try { result = JSON.parse(event.data); } catch (err) { return; }
      if (!result || result.type !== "magpie-http-result") return;
      const request = pending.get(result.id);
      if (request) request(result);
    });
  }

  class GatewayError extends Error {
    constructor(message, status) { super(message); this.status = status; }
  }

  const Bridge = {
    loadConfig(key, fallback) {
      if (android) return android.loadConfig(key, fallback);
      try { return root.localStorage.getItem(key) ?? fallback; } catch (err) { return fallback; }
    },
    saveConfig(key, value) {
      if (android) android.saveConfig(key, value);
      else root.localStorage.setItem(key, value);
    },
    showToast(message) {
      if (android) android.showToast(message);
    },
    async request(baseUrl, path, key) {
      const authorization = key ? (/^Bearer /i.test(key) ? key : `Bearer ${key}`) : "";
      let result;
      if (android) {
        result = await new Promise((resolve, reject) => {
          const id = String(++nextId);
          const timeout = setTimeout(() => {
            pending.delete(id);
            reject(new Error("网关请求超时"));
          }, 35000);
          pending.set(id, response => {
            clearTimeout(timeout);
            pending.delete(id);
            resolve(response);
          });
          try {
            android.request(id, baseUrl, path, authorization);
          } catch (err) {
            clearTimeout(timeout);
            pending.delete(id);
            reject(new Error("无法启动网关请求"));
          }
        });
      } else {
        const headers = { Accept: "application/json" };
        if (authorization) headers.Authorization = authorization;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);
        try {
          const response = await fetch(baseUrl + path, {
            headers, signal: controller.signal, redirect: "manual", cache: "no-store", credentials: "omit"
          });
          result = {
            status: response.type === "opaqueredirect" ? 302 : response.status,
            data: response.ok ? await response.text() : ""
          };
        } catch (err) {
          throw new Error(err.name === "AbortError" ? "网关请求超时" : "无法连接网关，请检查网络及地址");
        } finally {
          clearTimeout(timeout);
        }
      }
      if (result.error) throw new Error(result.error);
      if (result.status === 401 || result.status === 403) {
        throw new GatewayError(`鉴权失败 (HTTP ${result.status})，请检查网关密钥和权限`, result.status);
      }
      if (result.status >= 300 && result.status < 400) {
        throw new GatewayError(`网关返回重定向 (HTTP ${result.status})，请填写最终地址`, result.status);
      }
      if (result.status < 200 || result.status >= 300) throw new GatewayError(`HTTP ${result.status}`, result.status);
      try { return JSON.parse(result.data); } catch (err) { throw new Error("网关未返回有效 JSON"); }
    }
  };

  function normalizeGatewayUrl(value) {
    const input = value.trim();
    if (!input) throw new Error("请输入网关地址");
    let parsed;
    try { parsed = new URL(input); } catch (err) { throw new Error("请输入有效的 HTTP 或 HTTPS 网关地址"); }
    if (!/^https?:\/\//i.test(input) || !["http:", "https:"].includes(parsed.protocol)
        || parsed.port === "0" || parsed.username || parsed.password || input.includes("?") || input.includes("#")) {
      throw new Error("网关地址须为 HTTP 或 HTTPS，且不能包含账号、密码、查询参数或片段");
    }
    return parsed.href.replace(/\/+$/, "");
  }

  const isRecord = value => value != null && typeof value === "object" && !Array.isArray(value);
  const records = value => Array.isArray(value) ? value.filter(isRecord) : [];
  const apiList = value => {
    if (Array.isArray(value)) return records(value);
    if (isRecord(value) && Array.isArray(value.data)) return records(value.data);
    throw new Error("网关返回的数据结构不符合预期");
  };

  function resource(key) {
    if (key === "info") return ["/", value => {
      if (isRecord(value) && !value.error) return value;
      throw new Error("网关未返回版本信息");
    }];
    if (key === "quotas") return ["/v1/magpie/quotas", apiList];
    if (key === "models") return ["/v1/models", apiList];
    if (key === "requests") return ["/v1/magpie/usage/requests?limit=50", value => {
      if (isRecord(value) && Array.isArray(value.rows)) return { ...value, rows: records(value.rows) };
      throw new Error("网关未返回请求列表");
    }];
    const period = key.replace(/^usage:/, "");
    if (["today", "7d", "30d"].includes(period)) return [`/v1/magpie/usage?period=${period}`, value => {
      if (isRecord(value) && !value.error && ["cost", "calls", "input", "output", "series", "models", "agents"]
        .some(field => Object.prototype.hasOwnProperty.call(value, field))) return value;
      throw new Error("网关未返回用量统计");
    }];
    throw new Error("未知网关接口");
  }

  // A session belongs to one immutable URL/key pair. Replacing the session on a profile change
  // ensures a late reply never populates the next profile's cache.
  class GatewaySession {
    constructor(profile, transport = Bridge.request) {
      this.url = normalizeGatewayUrl(profile.url);
      this.key = typeof profile.key === "string" ? profile.key.trim() : "";
      if (/[\u0000-\u001f\u007f]/.test(this.key)) throw new Error("网关密钥不能包含控制字符或换行");
      this.transport = transport;
      this.cache = new Map();
      this.inFlight = new Map();
    }

    load(key, maxAge = 0) {
      const cached = this.cache.get(key);
      if (cached && Date.now() - cached.updatedAt < maxAge) return Promise.resolve(cached);
      if (this.inFlight.has(key)) return this.inFlight.get(key);
      const [path, parse] = resource(key);
      const promise = Promise.resolve().then(() => this.transport(this.url, path, this.key)).then(raw => {
        const current = { value: parse(raw), updatedAt: Date.now() };
        this.cache.set(key, current);
        return current;
      }).finally(() => this.inFlight.delete(key));
      this.inFlight.set(key, promise);
      return promise;
    }

    data(key) {
      return this.cache.get(key)?.value;
    }
  }

  // Magpie reports sent and TTFT as offsets from the request start, not independent
  // durations. flow_ms measures a subset of the response used to estimate speed.
  function splitTiming({ total, sent, ttft, own, retried = 0, queued = 0 }) {
    if (!(total > 0) || !(ttft > 0 && ttft <= total)) return [];
    const output = [
      ["provider", "发起请求至首个内容", ttft],
      ["flow", "首个内容至结束", total - ttft]
    ];
    if (!(sent > 0 && sent <= ttft)) return output;
    output[0] = ["provider", "发送完成至首个内容", ttft - sent];
    if (own == null || own + retried + queued > sent) {
      output.unshift(["sent", "发起请求至发送完成", sent]);
    } else {
      output.unshift(["magpie", "magpie 内部开销", own], ["retry", "重试与排队", retried + queued],
        ["sent", "连接及发送", sent - own - retried - queued]);
    }
    return output;
  }

  root.MagpieCore = { Bridge, GatewaySession, normalizeGatewayUrl, records, splitTiming };
})(window);
