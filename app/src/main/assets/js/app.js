(function () {
  "use strict";

  const { Bridge, GatewaySession, normalizeGatewayUrl, records, splitTiming } = window.MagpieCore;
  const $ = id => document.getElementById(id);
  const DASH = "—";
  const PERIODS = { today: "今日每小时分布", "7d": "近 7 天每日趋势", "30d": "近 30 天每日趋势" };
  const INTERVALS = [0, 15000, 30000, 60000, 300000];
  const TABS = ["quotas", "usage", "routing", "requests"];
  const state = {
    profiles: [], activeId: "", editingId: "", interval: 30000, redact: true,
    tab: "quotas", period: "today", session: null, refresh: null, timer: null,
    selectedRequest: null, catalogOpen: false, provider: "", query: "", onlyErrors: false,
    formTest: 0, deleteId: null, foreground: true
  };

  // Only templates authored here can supply markup. API fields and stored values are escaped,
  // including when interpolated into a quoted attribute. No dynamic event handlers in markup.
  class Markup { constructor(value) { this.value = value; } }
  function escaped(value) {
    if (value instanceof Markup) return value.value;
    if (Array.isArray(value)) return value.map(escaped).join("");
    if (!["string", "number", "boolean"].includes(typeof value)) return "";
    return String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }
  function html(parts, ...values) {
    return new Markup(parts.reduce((sum, part, index) => sum + (index ? escaped(values[index - 1]) : "") + part, ""));
  }
  function put(target, template) { (typeof target === "string" ? $(target) : target).innerHTML = template.value; }
  function text(id, value) { $(id).textContent = value ?? DASH; }
  function empty(message, details = "", action = "", label = "") {
    return html`<div class="state-box"><div class="state-title">${message}</div>
      ${details && html`<div class="state-desc">${details}</div>`}
      ${action && html`<button type="button" class="btn-secondary" data-action="${action}">${label}</button>`}</div>`;
  }
  function str(value) { return typeof value === "string" ? value : ""; }
  function num(value) {
    if (typeof value !== "number" && (typeof value !== "string" || value.trim() === "")) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  function positive(value) { const n = num(value); return n != null && n >= 0 ? n : null; }
  function sumKnown(...values) { return values.every(x => x != null) ? values.reduce((a, b) => a + b, 0) : null; }
  function percent(part, total) {
    return part == null || total == null || total <= 0 ? null : Math.min(100, Math.max(0, part / total * 100));
  }
  function number(value) {
    const n = num(value);
    if (n == null) return DASH;
    if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
    return n.toLocaleString();
  }
  const cost = value => num(value) == null ? DASH : `$${num(value).toFixed(2)}`;
  const pct = (value, digits = 0) => value == null ? DASH : `${value.toFixed(digits)}%`;
  const seconds = value => value == null ? DASH : `${(value / 1000).toFixed(2)} 秒`;

  function mask(value) {
    const name = str(value);
    if (!state.redact) return name;
    return name.replace(/([\w.!#$%&'*+/=?^`{|}~-]+)@([\w.-]+\.[a-z]{2,})/gi, (_, user, domain) => {
      return (user.length > 5 ? `${user.slice(0, 3)}***${user.slice(-2)}` : `${user[0]}***`) + `@${domain}`;
    });
  }

  function resetTime(value) {
    if (!str(value)) return DASH;
    const ms = Date.parse(value) - Date.now();
    if (!Number.isFinite(ms)) return DASH;
    if (ms <= 0) return "已到重置时间";
    const minutes = Math.floor(ms / 60000);
    if (minutes >= 1440) return `${Math.floor(minutes / 1440)} 天 ${Math.floor(minutes / 60) % 24} 小时后重置`;
    if (minutes >= 60) return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟后重置`;
    if (minutes) return `${minutes} 分钟后重置`;
    return `${Math.ceil(ms / 1000)} 秒后重置`;
  }
  function timestamp(value) {
    const time = typeof value === "number" ? value : Date.parse(str(value));
    return Number.isFinite(time) ? new Date(time).toLocaleString() : DASH;
  }

  const icons = {
    codex: html`<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm1 14.5h-2v-2h2zm0-4h-2V7h2z"/></svg>`,
    antigravity: html`<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2" fill="none"/><circle cx="12" cy="12" r="4"/></svg>`,
    openrouter: html`<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="6" cy="12" r="3"/><circle cx="18" cy="6" r="3"/><circle cx="18" cy="18" r="3"/><path d="M8.5 10.8l7-3.6m-7 6l7 3.6" stroke="currentColor" stroke-width="1.8"/></svg>`,
    magpie: html`<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2L2 7l10 5 10-5zM2 11l10 5 10-5v3l-10 5-10-5zm0 5l10 5 10-5v2l-10 5-10-5z"/></svg>`,
    default: html`<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2"/></svg>`
  };
  const icon = value => icons[Object.keys(icons).find(key => str(value).toLowerCase().includes(key)) || "default"];

  // Keep live data and last successful values separate from connection state.
  function activeResource() { return state.tab === "usage" ? `usage:${state.period}` : state.tab === "routing" ? "requests" : state.tab; }
  function updateStatus(status, message, error = "") {
    $("statusDot").className = "status-dot " + status;
    $("connectionBanner").style.display = error ? "block" : "none";
    text("bannerText", error);
    text("dataStatus", message);
  }
  function dataAge(entry) { return entry ? `最近成功更新：${new Date(entry.updatedAt).toLocaleTimeString()}` : "本页尚无数据"; }
  function canPoll() { return state.foreground && !document.hidden && state.session && state.interval; }
  function schedule() {
    clearTimeout(state.timer);
    state.timer = null;
    if (canPoll() && !state.refresh) state.timer = setTimeout(() => refresh(), state.interval);
  }
  function visibilityChanged() {
    schedule();
    if (canPoll()) {
      const entry = state.session.cache.get(activeResource());
      if (!entry || Date.now() - entry.updatedAt >= state.interval) refresh();
    }
  }
  function refresh(manual = false) {
    const session = state.session;
    if (!session) return Promise.resolve();
    const tab = state.tab;
    const key = activeResource();
    if (state.refresh?.tab === tab && state.refresh?.key === key) return state.refresh.promise;
    clearTimeout(state.timer);
    const call = { tab, key };
    state.refresh = call;
    const current = () => state.refresh === call && state.session === session;
    $("btnRefresh").classList.add("spinning");
    updateStatus("connecting", `正在刷新 · ${dataAge(session.cache.get(key))}`);

    const primary = session.load(key);
    // Version information is optional and never blocks the current page.
    session.load("info", 300000).then(entry => {
      if (state.session === session && str(entry.value.version)) {
        text("magpieVersion", `v${entry.value.version.replace(/^v/i, "")}`);
      }
    }).catch(() => {});
    const aux = tab === "routing" ? [["quotas", "账号额度", 30000], ["models", "模型目录", 300000]] : [];
    const outcomes = Promise.all(aux.map(([id, label, maxAge]) => session.load(id, manual ? 0 : maxAge)
      .then(() => { if (current()) renderRouting(); return ""; })
      .catch(() => `${label}${session.cache.has(id) ? "未更新（显示上次数据）" : "不可用"}`)));

    call.promise = (async () => {
      try {
        const entry = await primary;
        if (!current()) return;
        renderCurrent();
        const incomplete = str(entry.value?.unread) ? ["网关有部分日志未读取"] : [];
        updateStatus(incomplete.length ? "partial" : "connected", [dataAge(entry), ...incomplete].join(" · "));
        const warnings = [...incomplete, ...(await outcomes).filter(Boolean)];
        if (!current()) return;
        updateStatus(warnings.length ? "partial" : "connected", [dataAge(entry), ...warnings].join(" · "));
        if (manual) Bridge.showToast(warnings.length ? "已刷新，部分数据不可用" : "数据已更新");
      } catch (err) {
        if (!current()) return;
        const entry = session.cache.get(key);
        updateStatus("error", `${entry ? "显示上次数据 · " : ""}${dataAge(entry)}`, `刷新失败：${err.message}`);
        if (manual) Bridge.showToast("刷新失败，请查看页面提示");
      } finally {
        if (current()) {
          state.refresh = null;
          $("btnRefresh").classList.remove("spinning");
          schedule();
        }
      }
    })();
    return call.promise;
  }

  function selectTab(name) {
    if (!TABS.includes(name) || state.tab === name) return;
    state.tab = name;
    updateNavigation();
    renderCurrent();
    refresh();
  }
  function updateNavigation() {
    document.querySelectorAll(".tab-btn").forEach(button => {
      const active = button.dataset.tab === state.tab;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", active);
    });
    for (const tab of TABS) $("view-" + tab).style.display = tab === state.tab ? "block" : "none";
    document.querySelectorAll(".period-btn").forEach(button => {
      const active = button.dataset.period === state.period;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", active);
    });
  }
  function renderCurrent() {
    const data = state.session?.data(activeResource());
    if (state.tab === "quotas") renderQuotas(data);
    if (state.tab === "usage") renderUsage(data);
    if (state.tab === "routing") renderRouting();
    if (state.tab === "requests") renderRequests(data);
  }

  function walletTotals(items) {
    const sums = new Map();
    for (const item of items) {
      if (item.sharedBalance || item.creditsPool) continue;
      const value = str(item.balance).trim();
      const prefix = /^([¥￥$€£]|[A-Z]{3})\s*(-?\d+(?:,\d{3})*(?:\.\d+)?)$/.exec(value);
      const suffix = /^(-?\d+(?:,\d{3})*(?:\.\d+)?)\s+([A-Z]{3})$/.exec(value);
      if (!prefix && !suffix) continue;
      const unit = prefix ? prefix[1] : suffix[2];
      const currency = unit === "￥" ? "¥" : unit;
      const amount = num((prefix ? prefix[2] : suffix[1]).replace(/,/g, ""));
      if (amount != null) sums.set(currency, (sums.get(currency) ?? 0) + amount);
    }
    return Array.from(sums, ([currency, amount]) => `${currency}${currency.length > 1 ? " " : ""}${amount.toFixed(2)}`).join(" · ") || DASH;
  }
  function quotaWindow(win) {
    const asText = win.text || win.unlimited || win.notReadSince || win.balance != null;
    const used = asText ? null : positive(win.used);
    const rawRemaining = asText ? null : positive(win.remaining) ?? (used == null ? null : 100 - used);
    const remaining = rawRemaining == null ? null : Math.max(0, Math.min(100, rawRemaining));
    const tone = remaining == null ? "" : remaining <= 10 ? "crimson" : remaining <= 30 ? "amber" : "jade";
    return html`<div class="quota-window-item">
      <div class="window-header"><span class="window-name">${win.name || "配额窗口"}</span>
        <span class="window-percent ${tone}">${win.unlimited ? "不限量" : remaining == null ? "" : `剩余 ${pct(remaining)}`}</span></div>
      ${remaining == null ? "" : html`<div class="progress-track"><div class="progress-bar ${tone}" style="width:${remaining}%"></div></div>`}
      <div class="window-footer"><span>${win.notReadSince ? "重置后尚未读取" : (win.balanceText || win.display
        || (used == null ? "" : `已用 ${pct(used)}`))}</span>
        <span class="reset-time">${win.resetsAt ? resetTime(win.resetsAt) : ""}</span></div>
    </div>`;
  }
  function renderQuotas(items) {
    text("statTotalAccounts", items?.length ?? DASH);
    text("statActiveSubs", items ? items.filter(a => a.kind === "subscription" || (!a.kind && records(a.windows).length)).length : DASH);
    text("statTotalBalance", items ? walletTotals(items) : DASH);
    if (!items?.length) {
      put("quotasList", !state.session
        ? empty("欢迎使用 MagpieBoard", "先添加 Magpie 网关地址和密钥，即可查看额度与用量。", "open-settings", "配置网关")
        : empty(items ? "网关没有返回配额卡片" : "暂无配额数据"));
      return;
    }
    put("quotasList", html`${items.map(item => {
      const windows = records(item.windows);
      const isSub = item.kind === "subscription" || (!item.kind && windows.length > 0);
      const plan = item.plan || (isSub ? "订阅套餐" : item.kind === "plan" ? "按量套餐" : "按量钱包");
      const reading = item.asOf || item.readAt;
      return html`<div class="quota-card">
        <div class="quota-card-header"><div class="provider-info"><div class="provider-avatar">${icon(item.provider)}</div>
          <div class="provider-text"><div class="name">${mask(item.name || item.provider) || "Magpie"}</div>
          <div class="user">${mask(item.user)}</div></div></div>
          <span class="badge ${isSub ? "plan-plus" : "plan-balance"}">${plan}</span></div>
        ${reading || item.error || item.readError || item.readDeferred ? html`<div class="quota-reading">
          ${item.error || item.readError ? "供应商额度读取失败" : item.readDeferred ? "本次未向供应商读取" : item.asOf ? "供应商上次读数" : "供应商读取时间"}
          ${reading ? ` · ${timestamp(reading)}` : ""}</div>` : ""}
        ${windows.length ? html`<div class="quota-windows">${windows.map(quotaWindow)}</div>` : ""}
        ${item.balance == null ? "" : html`<div class="balance-display"><div class="balance-amount">${item.balance}</div>
          <div class="balance-details">${records(item.balanceSplit).map(part => html`<span class="balance-pill">${part.label}: <strong>${part.text}</strong></span>`)}</div></div>`}
      </div>`;
    })}`);
  }

  function renderUsage(data) {
    const usage = data || {};
    const input = positive(usage.input), output = positive(usage.output), cache = positive(usage.cache_read);
    const written = positive(usage.cache_write);
    const prompt = sumKnown(input, cache, written ?? 0);
    const reportedHitRate = positive(usage.cache_hit_rate);
    const hitRate = reportedHitRate != null && reportedHitRate <= 1 ? reportedHitRate * 100
      : percent(cache, prompt == null ? null : prompt - (positive(usage.cache_unknown) ?? 0));
    text("metricCost", cost(usage.cost));
    text("metricCostSub", positive(usage.unpriced) ? `${number(usage.unpriced)} 次请求没有已知价格` : "按网关计价 (USD)");
    text("metricCalls", number(usage.calls));
    text("metricCallsSub", `错误：${number(usage.errors)} (${pct(percent(positive(usage.errors), positive(usage.calls)), 1)})`);
    text("metricCacheHit", pct(hitRate, 1));
    text("metricCacheSub", `缓存读取：${number(cache)}`);
    text("metricInput", number(input));
    text("metricInputSub", `缓存写入：${number(usage.cache_write)}`);
    text("metricOutput", number(output));
    text("metricOutputSub", `思考过程：${number(usage.reasoning)}`);
    text("chartTitle", `调用趋势 · ${PERIODS[state.period]}`);
    const series = records(usage.series);
    const max = series.reduce((high, pt) => Math.max(high, positive(pt.calls) ?? 0), 1);
    put("chartContainer", series.length ? html`${series.map(pt => html`<div class="chart-col"
      title="${pt.label}: ${number(pt.calls)} 次调用 · ${cost(pt.cost)}">
      <div class="chart-bar-fill" style="height:${percent(positive(pt.calls), max) ?? 0}%"></div>
      <div class="chart-bar-label">${pt.label}</div></div>`)}` : empty(data ? "暂无趋势数据" : "暂无用量数据"));
    const ranking = (items, model) => items.length ? html`${items.map(item => html`<div class="rank-item">
      <div class="rank-item-info"><span class="rank-item-name">${mask(item.name || item.model || item.id) || DASH}</span>
      <span class="rank-item-sub">${model ? `${str(item.provider)} · In: ${number(item.input)} | Out: ${number(item.output)}`
        : `Tokens: ${number(sumKnown(positive(item.input), positive(item.output)))}`}</span></div>
      <div class="rank-item-stats"><div class="rank-item-cost">${cost(item.cost)}</div>
      <div class="rank-item-calls">${number(item.calls)} calls</div></div></div>`)}` : empty(DASH);
    put("modelsUsageList", ranking(records(usage.models).slice(0, 15), true));
    put("agentsUsageList", ranking(records(usage.agents), false));
  }

  function requestFailed(row) { return !row.canceled && (Boolean(row.err || row.error) || positive(row.status) >= 400); }
  function renderRequests(data) {
    const rows = (data?.rows ?? []).filter(row => !state.onlyErrors || requestFailed(row));
    put("requestsList", rows.length ? html`${rows.slice(0, 30).map(row => {
      const status = positive(row.status) || null;
      const failed = requestFailed(row);
      const label = row.canceled ? "已取消" : failed ? (status == null ? "失败" : `${status} · 失败`) : (status ?? DASH);
      return html`<div class="req-item">
        <div class="req-header"><span class="req-agent">${mask(row.agent || row.agentName) || "Agent"} · ${row.provider || DASH}</span>
          <span class="req-time">${timestamp(row.t)}</span></div>
        <div class="req-model">${row.req || row.model || DASH} &rarr; ${row.served || row.model || DASH}</div>
        <div class="req-footer"><span>In: ${row.usage_unknown ? DASH : number(row.in)} | Out: ${row.usage_unknown ? DASH : number(row.out)} | ${seconds(positive(row.ms))}</span>
          <span class="badge ${failed ? "request-failed" : ""}">${label}</span></div>
      </div>`;
    })}` : empty(!data ? "暂无请求数据" : state.onlyErrors ? "未发现错误请求" : "暂无请求记录"));
  }

  function requestKey(row) {
    return JSON.stringify([row.id, row.route_id, row.rid, row.t, row.agent, row.req, row.model, row.served, row.providerAccount, row.ms, row.in, row.out]);
  }
  function gatewayRows(summary) {
    return (summary?.rows || []).filter(row => !row.source || row.source === "through").slice(0, 8);
  }
  function renderRouting() {
    const summary = state.session?.data("requests");
    const totals = summary?.through || summary;
    const rows = gatewayRows(summary);
    const models = state.session?.data("models") || [];
    const selected = rows.findIndex(row => state.selectedRequest === requestKey(row));
    if (selected < 0) state.selectedRequest = null;
    const active = Math.max(0, selected);
    const row = rows[active];
    const scroll = $("decisionSelectorRow").scrollLeft;
    put("decisionSelectorRow", html`${rows.map((item, index) => html`<button type="button"
      class="decision-chip ${index === active ? "active" : ""}" aria-pressed="${index === active}"
      data-action="select-request" data-index="${index}">${index === 0 ? "最新" : `#${index + 1}`} ·
      ${mask(item.agentName || item.agent) || "Agent"} (${str(item.served || item.model).split("/").pop() || DASH})</button>`)}`);
    $("decisionSelectorRow").scrollLeft = scroll;
    text("routeStatCalls", number(totals?.calls));
    text("routeStatReroutes", number(totals?.retried));
    text("routeStatErrors", number(totals?.errors));
    text("decisionTimestamp", row ? timestamp(row.t) : "");
    $("routeDetails").hidden = !row;
    if (row) {
      renderTopology(row, state.session.data("quotas"));
      renderDecision(row, models);
    } else {
      put("topoContainer", empty(summary ? "近期记录中没有经网关转发的请求" : "暂无路由数据"));
      for (const id of ["decisionBulletsList", "timingBarTrack", "timingLegend", "treemapGrid"]) put(id, html``);
      text("contextMainStat", DASH);
      text("contextCacheBadge", DASH);
      $("contextBarFill").style.width = "0%";
    }
    $("btnToggleModelCatalog").setAttribute("aria-expanded", state.catalogOpen);
    text("btnToggleModelCatalog", state.catalogOpen ? "收起模型表" : `全部模型 (${state.session?.cache.has("models") ? models.length : DASH})`);
    $("modelCatalogSection").style.display = state.catalogOpen ? "block" : "none";
    if (state.catalogOpen) renderCatalog();
  }

  function renderTopology(row, quotas) {
    const agent = mask(row.agentName || row.agent) || DASH;
    const requested = row.req || row.model || DASH;
    const served = row.served || row.model || DASH;
    const provider = row.providerName || row.provider || DASH;
    const host = new URL(state.session.url).host;
    const account = str(row.providerAccount);
    const providerId = str(row.provider).toLowerCase();
    const candidates = (quotas || []).filter(item => providerId && str(item.provider).toLowerCase() === providerId);
    const node = (kind, name, model, image) => html`<div class="topo-node ${kind}"><div class="topo-node-icon">${image}</div>
      <div class="topo-node-name">${name}</div><div class="topo-node-sub" title="${model}">${model}</div></div>`;
    const candidate = item => {
      const matched = account && [item.user, item.accountId, item.id, item.name].some(value => value === account);
      const win = records(item.windows).find(window => !window.text && !window.unlimited && !window.notReadSince && window.balance == null);
      return html`<div class="routing-acc-row ${matched ? "active" : ""}"><div class="routing-acc-left">
        <div class="routing-acc-dot ${matched ? "active" : ""}"></div><div class="routing-acc-text">
        <span class="routing-acc-name">${mask(item.user || item.name) || DASH}</span>
        <span class="routing-acc-plan">${item.plan || DASH}</span></div></div>
        <div class="routing-acc-badge ${matched ? "hit" : "idle"}">${matched ? "记录中的账号" : html`
        <span class="acc-used">${win?.used == null ? (item.balance || DASH) : `已用 ${pct(positive(win.used))}`}</span>
        <span class="acc-reset">${win?.resetsAt ? resetTime(win.resetsAt) : ""}</span>`}</div></div>`;
    };
    put("topoContainer", html`<div class="topo-flow">
      ${node("agent", agent, requested, icon(agent))}<div class="topo-arrow">&rarr;</div>
      ${node("gateway", "magpie", host, icon("magpie"))}<div class="topo-arrow">&rarr;</div>
      ${node("", provider, served, icon(providerId))}</div>
      <div class="routing-group-box"><div class="routing-group-header"><div class="routing-group-title">${provider} · 账号额度</div>
      <div class="routing-group-desc">请求记录中的账号：${mask(account) || DASH}。以下是同供应商的额度快照，不代表请求当时的候选名单或排序。</div></div>
      <div class="routing-accounts-list">${candidates.length ? candidates.map(candidate)
        : empty(quotas ? "额度接口没有同供应商的账号" : "暂无账号额度数据")}</div></div>`);
  }

  function renderDecision(row, models) {
    const duration = positive(row.ms);
    const ttft = positive(row.ttft_ms);
    const phases = splitTiming({ total: duration, sent: positive(row.sent_ms), ttft, own: positive(row.own_ms),
      retried: positive(row.retried_ms) ?? 0, queued: positive(row.queued_ms) ?? 0 }).filter(([, , value]) => value > 0);
    put("timingBarTrack", html`${phases.map(([type, label, value]) => html`
      <div class="timing-seg ${type}" style="width:${percent(value, duration)}%" title="${label}：${seconds(value)}"></div>`)}`);
    $("timingBarTrack").hidden = !phases.length;
    put("timingLegend", html`${phases.map(([type, label, value]) => html`<div class="timing-legend-item">
      <div class="timing-legend-dot ${type}"></div>${label}：${seconds(value)}</div>`)}
      <div class="timing-legend-item">首个内容 (TTFT)：${seconds(ttft)}</div>
      <div class="timing-legend-item">首段正文：${seconds(positive(row.first_text_ms))}</div>
      <div class="timing-legend-item">总用时：${seconds(duration)}</div>`);
    const input = row.usage_unknown ? null : positive(row.in);
    const output = row.usage_unknown ? null : positive(row.out);
    const cache = row.usage_unknown || row.cache_unknown ? null : positive(row.cache_read);
    const written = positive(row.cache_write) ?? 0;
    const cacheRate = pct(percent(cache, sumKnown(input, cache, written)));
    put("decisionBulletsList", html`<div class="decision-bullet"><div class="decision-bullet-dot"></div><div>
      <strong>${mask(row.agentName || row.agent) || "客户端"}</strong> 请求 ${row.req || row.model || DASH}，
      由 ${row.providerName || row.provider || DASH} 处理，实际模型：${row.served || row.model || DASH}。</div></div>
      <div class="decision-bullet"><div class="decision-bullet-dot"></div><div>
      账号：${mask(row.providerAccount) || DASH} · 推理强度：${row.effort || DASH} · 尝试次数：${number(row.tries)}。
      ${row.route_reason ? html`<br>网关给出的原因：${mask(row.route_reason)}` : ""}</div></div>`);
    const actual = [row.served, row.model].map(str).filter(Boolean);
    let model = models.find(item => actual.includes(item.id));
    if (!model && actual.length) {
      const aliases = models.filter(item => actual.includes(str(item.id).split("/").pop()));
      if (aliases.length === 1) model = aliases[0];
    }
    const capacity = positive(model?.context_window) || positive(model?.context_length);
    const used = sumKnown(input, output, cache, written);
    const usedPercent = percent(used, capacity);
    const remaining = used != null && capacity ? Math.max(0, capacity - used) : null;
    text("contextMainStat", `上下文估算：${number(used)} / ${number(capacity)} token (${pct(usedPercent)})`);
    text("contextCacheBadge", `输入缓存命中 ${cacheRate}`);
    $("contextBarFill").style.width = `${usedPercent ?? 0}%`;
    const cells = [["缓存读取", cache, "#10B981"], ["新增输入（含缓存写入）", sumKnown(input, written), "#3B82F6"], ["输出内容", output, "#F59E0B"],
      ["思考推理", row.reasoning_hidden ? null : positive(row.reasoning), "#8B5CF6"], ["估算剩余空间", remaining, "#6B7280"]];
    put("treemapGrid", html`${cells.map(([label, value, color]) => html`<div class="treemap-cell" style="border-left:3px solid ${color}">
      <div class="treemap-cell-label">${label}</div><div class="treemap-cell-val">${number(value)}</div></div>`)}`);
  }

  function renderCatalog() {
    const models = state.session?.data("models");
    const providers = [...new Set((models || []).map(item => str(item.owned_by)).filter(Boolean))].sort();
    if (!providers.includes(state.provider)) state.provider = "";
    put("providerFilters", html`${["", ...providers].map(provider => html`<button type="button"
      class="filter-chip ${state.provider === provider ? "active" : ""}" aria-pressed="${state.provider === provider}"
      data-action="filter-provider" data-provider="${provider}">${provider || "全部"}</button>`)}`);
    renderCatalogList();
  }
  function renderCatalogList() {
    const models = state.session?.data("models");
    const filtered = (models || []).filter(item => (!state.provider || item.owned_by === state.provider)
      && [item.id, item.display_name, item.owned_by].map(str).join(" ").toLowerCase().includes(state.query));
    put("routingModelsList", filtered.length ? html`${filtered.map(item => {
      const tags = [];
      const capacity = positive(item.context_length) || positive(item.context_window);
      if (capacity) tags.push(`上下文: ${number(capacity)}`);
      if (positive(item.max_output_tokens)) tags.push(`最大输出: ${number(item.max_output_tokens)}`);
      if (item.reasoning === true) tags.push("深度推理");
      if (Array.isArray(item.modalities?.input)) tags.push(item.modalities.input.map(str).filter(Boolean).join("+"));
      return html`<div class="model-card"><div class="model-card-header"><span class="model-display-name">${item.display_name || item.id || DASH}</span>
        <span class="badge">${item.owned_by || DASH}</span></div><div class="model-id">${item.id}</div>
        <div class="model-tags">${tags.map(tag => html`<span class="tag">${tag}</span>`)}</div></div>`;
    })}` : empty(models ? "未匹配到任何模型" : "暂无模型目录"));
  }

  function loadSettings() {
    try {
      const ids = new Set();
      state.profiles = records(JSON.parse(Bridge.loadConfig("magpie_profiles", "[]"))).filter(profile => {
        const id = str(profile.id);
        if (!id || ids.has(id) || !str(profile.url)) return false;
        ids.add(id);
        return true;
      }).map(profile => ({ id: profile.id, name: str(profile.name), url: profile.url, key: str(profile.key) }));
    } catch (err) { state.profiles = []; }
    const interval = Number(Bridge.loadConfig("magpie_autorefresh", "30000"));
    state.interval = INTERVALS.includes(interval) ? interval : 30000;
    state.redact = Bridge.loadConfig("magpie_redact_email", "true") !== "false";
    const id = Bridge.loadConfig("magpie_active_profile_id", "");
    state.activeId = (state.profiles.find(item => item.id === id) || state.profiles[0])?.id || "";
  }
  function persistProfiles() { Bridge.saveConfig("magpie_profiles", JSON.stringify(state.profiles)); }
  function activateProfile(id) {
    clearTimeout(state.timer);
    state.refresh = null;
    state.session = null;
    state.activeId = id;
    state.selectedRequest = null;
    state.provider = "";
    state.query = "";
    $("modelSearchInput").value = "";
    $("btnRefresh").classList.remove("spinning");
    text("magpieVersion", DASH);
    const profile = state.profiles.find(item => item.id === id);
    text("profileName", profile?.name || (profile ? "我的网关" : "未配置网关"));
    if (profile) {
      try { state.session = new GatewaySession(profile); } catch (err) { updateStatus("error", "本页尚无数据", err.message); }
    } else updateStatus("", "请先配置网关");
    // Clear all profile-specific DOM immediately, even on hidden tabs.
    renderQuotas();
    renderUsage();
    renderRouting();
    renderRequests();
    return refresh();
  }

  function fillForm(profile) {
    state.deleteId = null;
    state.editingId = profile?.id || "";
    $("cfgProfileName").value = profile?.name || "";
    $("cfgGatewayUrl").value = profile?.url || "";
    $("cfgGatewayKey").value = profile?.key || "";
    $("cfgAutoRefresh").value = String(state.interval);
    $("cfgRedactEmail").checked = state.redact;
    showKey(false);
    text("cfgModeBadge", profile ? "编辑配置" : "新建配置");
    text("btnSaveConfig", profile ? "保存配置并连接" : "添加配置并连接");
    resetFormTest();
  }
  function resetFormTest() {
    state.formTest++;
    $("btnTestConn").disabled = false;
    $("testResultBox").style.display = "none";
    $("cleartextWarning").hidden = !/^http:\/\//i.test($("cfgGatewayUrl").value.trim());
  }
  function showKey(visible) {
    $("cfgGatewayKey").type = visible ? "text" : "password";
    text("btnToggleKeyVisibility", visible ? "隐藏" : "显示");
    $("btnToggleKeyVisibility").setAttribute("aria-pressed", visible);
  }
  function closeSettings() {
    $("settingsModal").classList.remove("open");
    showKey(false);
    $("cfgGatewayKey").value = "";
    resetFormTest();
  }
  function closeSwitcher() { $("profileSwitcherModal").classList.remove("open"); }
  function openSettings(id = state.activeId) {
    closeSwitcher();
    fillForm(state.profiles.find(item => item.id === id));
    renderSavedProfiles();
    $("settingsModal").classList.add("open");
  }
  function showFormResult(kind, message) {
    const box = $("testResultBox");
    box.className = `test-result-box ${kind}`;
    box.style.display = "block";
    box.textContent = message;
  }
  function readProfile() {
    const url = normalizeGatewayUrl($("cfgGatewayUrl").value);
    const key = $("cfgGatewayKey").value.trim();
    if (/[\u0000-\u001f\u007f]/.test(key)) throw new Error("网关密钥不能包含控制字符或换行");
    return { url, key, name: $("cfgProfileName").value.trim() || new URL(url).host };
  }
  async function testConnection() {
    const test = ++state.formTest;
    let session;
    try { session = new GatewaySession(readProfile()); } catch (err) { showFormResult("error", err.message); return; }
    $("btnTestConn").disabled = true;
    showFormResult("", "正在验证网关接口…");
    const start = Date.now();
    try {
      let detail;
      try {
        const result = await session.load("quotas");
        detail = `配额接口可用 · ${result.value.length} 张配额卡片`;
      } catch (err) {
        if (![403, 404].includes(err.status) || state.formTest !== test) throw err;
        await session.load("requests");
        detail = `请求明细接口可用；额度接口不可用 (HTTP ${err.status})`;
      }
      if (state.formTest !== test) return;
      const elapsed = Date.now() - start;
      showFormResult("success", `${detail} · ${elapsed} ms`);
      session.load("info").then(entry => {
        const version = str(entry.value.version);
        if (state.formTest === test && version) {
          $("testResultBox").textContent += `\n网关版本：v${version.replace(/^v/i, "")}`;
        }
      }).catch(() => {});
    } catch (err) {
      if (state.formTest === test) showFormResult("error", `连接失败：${err.message}`);
    } finally {
      if (state.formTest === test) $("btnTestConn").disabled = false;
    }
  }
  function saveSettings() {
    let profile;
    try {
      profile = readProfile();
      profile.id = state.editingId || `prof_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const index = state.profiles.findIndex(item => item.id === profile.id);
      if (index === -1) state.profiles.push(profile);
      else state.profiles[index] = profile;
      const interval = Number($("cfgAutoRefresh").value);
      state.interval = INTERVALS.includes(interval) ? interval : 30000;
      state.redact = $("cfgRedactEmail").checked;
      persistProfiles();
      Bridge.saveConfig("magpie_active_profile_id", profile.id);
      Bridge.saveConfig("magpie_autorefresh", String(state.interval));
      Bridge.saveConfig("magpie_redact_email", String(state.redact));
    } catch (err) { showFormResult("error", err.message); return; }
    closeSettings();
    closeSwitcher();
    activateProfile(profile.id);
  }
  function selectProfile(id) {
    if (!state.profiles.some(item => item.id === id)) return;
    Bridge.saveConfig("magpie_active_profile_id", id);
    closeSettings();
    closeSwitcher();
    if (id !== state.activeId || !state.session) activateProfile(id);
  }
  function deleteProfile(id) {
    if (state.deleteId !== id) {
      state.deleteId = id;
      renderSavedProfiles();
      return;
    }
    state.deleteId = null;
    state.profiles = state.profiles.filter(item => item.id !== id);
    persistProfiles();
    if (state.activeId === id) {
      const nextId = state.profiles[0]?.id || "";
      Bridge.saveConfig("magpie_active_profile_id", nextId);
      activateProfile(nextId);
    }
    if (state.editingId === id) fillForm(state.profiles.find(item => item.id === state.activeId));
    renderSavedProfiles();
  }
  function renderSavedProfiles() {
    put("savedProfilesList", state.profiles.length ? html`${state.profiles.map(item => html`<div class="saved-profile">
      <button type="button" class="saved-profile-name" data-action="edit-profile" data-id="${item.id}">
        <strong>${item.name || "我的网关"}</strong><span>${item.url}</span></button>
      ${item.id === state.activeId ? html`<span class="badge">当前</span>` : html`
        <button type="button" class="btn-secondary" data-action="select-profile" data-id="${item.id}">切换</button>`}
      <button type="button" class="btn-secondary request-failed" data-action="delete-profile" data-id="${item.id}">${state.deleteId === item.id ? "确认删除" : "删除"}</button>
    </div>`)}` : empty("暂无保存的网关"));
  }
  function openSwitcher() {
    if (!state.profiles.length) { openSettings(); return; }
    put("quickProfilesContainer", html`${state.profiles.map(item => html`<button type="button" class="saved-profile-name profile-option"
      data-action="select-profile" data-id="${item.id}"><strong>${item.name || "我的网关"}${item.id === state.activeId ? " · 当前" : ""}</strong>
      <span>${item.url}</span></button>`)}`);
    $("profileSwitcherModal").classList.add("open");
  }
  function handleBack() {
    if ($("settingsModal").classList.contains("open")) { closeSettings(); return true; }
    if ($("profileSwitcherModal").classList.contains("open")) { closeSwitcher(); return true; }
    return false;
  }

  function bindEvents() {
    const actions = new Map([
      ["open-settings", () => openSettings()], ["close-settings", closeSettings], ["close-switcher", closeSwitcher],
      ["new-profile", () => { fillForm(); renderSavedProfiles(); }], ["test-connection", testConnection], ["save-profile", saveSettings],
      ["toggle-key", () => showKey($("cfgGatewayKey").type === "password")],
      ["fill-url", data => { $("cfgGatewayUrl").value = data.url; resetFormTest(); }],
      ["edit-profile", data => openSettings(data.id)], ["select-profile", data => selectProfile(data.id)],
      ["delete-profile", data => deleteProfile(data.id)],
      ["select-request", data => {
        const index = Number(data.index);
        const row = gatewayRows(state.session?.data("requests"))[index];
        if (!row) return;
        state.selectedRequest = index === 0 ? null : requestKey(row);
        renderRouting();
        $("decisionSelectorRow").querySelector(`[data-index="${index}"]`)?.focus();
      }],
      ["filter-provider", data => { state.provider = data.provider; renderCatalog(); $("providerFilters").querySelector(".active")?.focus(); }]
    ]);
    document.addEventListener("click", event => {
      const button = event.target.closest("[data-action]");
      if (button) actions.get(button.dataset.action)?.(button.dataset);
    });
    document.querySelectorAll(".tab-btn").forEach(button => button.addEventListener("click", () => selectTab(button.dataset.tab)));
    document.querySelectorAll(".period-btn").forEach(button => button.addEventListener("click", () => {
      const period = button.dataset.period;
      if (!Object.prototype.hasOwnProperty.call(PERIODS, period) || state.period === period) return;
      state.period = period;
      updateNavigation();
      renderUsage(state.session?.data(activeResource()));
      refresh();
    }));
    $("btnRefresh").addEventListener("click", () => state.session ? refresh(true) : openSettings());
    $("btnSettings").addEventListener("click", () => openSettings());
    $("profileChip").addEventListener("click", openSwitcher);
    $("cfgGatewayUrl").addEventListener("input", resetFormTest);
    $("cfgGatewayKey").addEventListener("input", resetFormTest);
    $("settingsModal").addEventListener("click", event => { if (event.target === $("settingsModal")) closeSettings(); });
    $("profileSwitcherModal").addEventListener("click", event => { if (event.target === $("profileSwitcherModal")) closeSwitcher(); });
    $("btnToggleModelCatalog").addEventListener("click", () => { state.catalogOpen = !state.catalogOpen; renderRouting(); });
    $("modelSearchInput").addEventListener("input", event => {
      state.query = event.target.value.trim().toLowerCase();
      renderCatalogList();
    });
    $("btnToggleOnlyErrors").addEventListener("click", event => {
      state.onlyErrors = !state.onlyErrors;
      event.currentTarget.classList.toggle("active", state.onlyErrors);
      event.currentTarget.setAttribute("aria-pressed", state.onlyErrors);
      renderRequests(state.session?.data("requests"));
    });
    document.addEventListener("keydown", event => { if (event.key === "Escape" && handleBack()) event.preventDefault(); });
    document.addEventListener("visibilitychange", visibilityChanged);
  }

  window.handleAndroidBack = handleBack;
  window.setAndroidForeground = visible => { state.foreground = visible; visibilityChanged(); };
  document.addEventListener("DOMContentLoaded", () => {
    loadSettings();
    bindEvents();
    updateNavigation();
    activateProfile(state.activeId);
  });
})();
