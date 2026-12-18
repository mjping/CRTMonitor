import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import moment from "moment";
import ChinaRailway from "./cr.js";
import { Notifications } from "./notifications.js";
import { sleep, time, log, asset, getRecentLogs } from "./utils.js";

export function formatDisplayDate(dateStr) {
  const s = String(dateStr || "");
  if (/^\d{8}$/.test(s)) {
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  }
  return s;
}

export function parseClockToMinutes(clockStr) {
  const m = String(clockStr || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

export function parseDurationToMinutes(lishiStr) {
  const m = String(lishiStr || "").trim().match(/^(\d{1,3}):(\d{2})$/);
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  if (h >= 99 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

export function matchesRouteFilter(trainInfo, filter) {
  if (!filter || typeof filter !== "object") return true;

  const code = String(trainInfo.station_train_code || "").toUpperCase();
  if (filter.excludeHighSpeed && /^[GTC]/.test(code)) {
    return false;
  }

  const hasTimeRule = Boolean(
    filter.startTimeMin || filter.startTimeMax || filter.arriveTimeMax
  );
  if (hasTimeRule) {
    const startMin = parseClockToMinutes(trainInfo.start_time);
    const arriveClockMin = parseClockToMinutes(trainInfo.arrive_time);
    if (startMin === null || arriveClockMin === null) {
      return false;
    }

    if (filter.startTimeMin) {
      const minStart = parseClockToMinutes(filter.startTimeMin);
      if (minStart !== null && startMin < minStart) {
        return false;
      }
    }

    if (filter.startTimeMax) {
      const maxStart = parseClockToMinutes(filter.startTimeMax);
      if (maxStart !== null && startMin > maxStart) {
        return false;
      }
    }

    if (filter.arriveTimeMax) {
      const maxArrive = parseClockToMinutes(filter.arriveTimeMax);
      if (maxArrive !== null) {
        const durMin = parseDurationToMinutes(trainInfo.lishi);
        // 有历时则精确计算总到达分钟，自动排除次日/隔日到达车次
        const totalArriveMin =
          durMin !== null
            ? startMin + durMin
            : arriveClockMin < startMin
              ? arriveClockMin + 24 * 60
              : arriveClockMin;
        if (totalArriveMin > maxArrive) {
          return false;
        }
      }
    }
  }

  return true;
}

export function describeRouteFilter(filter) {
  if (!filter || typeof filter !== "object") return "全部车次";
  const parts = [];
  if (filter.excludeHighSpeed) parts.push("非高铁");
  if (filter.startTimeMin) parts.push(`发车≥${filter.startTimeMin}`);
  if (filter.startTimeMax) parts.push(`发车≤${filter.startTimeMax}`);
  if (filter.arriveTimeMax) parts.push(`当日到达≤${filter.arriveTimeMax}`);
  if (Array.isArray(filter.seatCategory) && filter.seatCategory.length) {
    parts.push(`席别:${filter.seatCategory.join("/")}`);
  }
  return parts.length ? `[自动筛选] ${parts.join(" | ")}` : "全部车次";
}

export function buildTrainStateKey(date, code, fromName, toName, seatCategory) {
  const seats = Array.isArray(seatCategory) && seatCategory.length
    ? [...seatCategory].sort().join(",")
    : "*";
  return `${date}|${code}|${fromName}|${toName}|${seats}`;
}

export const VALID_SEAT_CATEGORIES = [
  "商务座",
  "特等座",
  "优选一等座",
  "一等座",
  "二等座",
  "高级软卧",
  "软卧",
  "硬卧",
  "软座",
  "硬座",
  "无座",
  "其他",
  "YB",
  "SRRB",
];

function normalizeStringList(arr) {
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.map((s) => String(s || "").trim()).filter(Boolean))];
}

export function resolveRuntimeFeishuConfig(config, env = process.env) {
  const f = config?.feishu && typeof config.feishu === "object" ? config.feishu : {};
  const domainRaw = String(f.domain || env.FEISHU_DOMAIN || "feishu")
    .trim()
    .toLowerCase();
  return {
    enabled: Boolean(f.enabled),
    appId: String(f.appId || env.FEISHU_APP_ID || "").trim(),
    appSecret: String(f.appSecret || env.FEISHU_APP_SECRET || "").trim(),
    domain: domainRaw === "lark" ? "lark" : "feishu",
    requireMentionInGroup: f.requireMentionInGroup === undefined ? true : Boolean(f.requireMentionInGroup),
    allowedUsers: normalizeStringList(f.allowedUsers),
    allowedChats: normalizeStringList(f.allowedChats),
  };
}

export const DEFAULT_AI_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1";
export const DEFAULT_AI_MODEL = "qwen3.8-flash";

export function resolveRuntimeAiConfig(config, env = process.env) {
  const a = config?.ai && typeof config.ai === "object" ? config.ai : {};
  const baseUrl = String(a.baseUrl || env.AI_BASE_URL || DEFAULT_AI_BASE_URL)
    .trim()
    .replace(/\/+$/, "");
  const apiKey = String(a.apiKey || env.AI_API_KEY || env.DASHSCOPE_API_KEY || "").trim();
  const model = String(a.model || env.AI_MODEL || DEFAULT_AI_MODEL).trim() || DEFAULT_AI_MODEL;
  const temp = Number(a.temperature);
  const timeoutMs = Number(a.timeoutMs);
  const maxHistoryTurns = Number(a.maxHistoryTurns);
  const maxToolRounds = Number(a.maxToolRounds);
  const enableThinking =
    a.enableThinking === undefined ? undefined : Boolean(a.enableThinking);

  return {
    baseUrl,
    apiKey,
    model,
    enableThinking,
    temperature: Number.isFinite(temp) && temp >= 0 && temp <= 2 ? temp : 0.1,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs >= 3000 ? Math.floor(timeoutMs) : 30000,
    maxHistoryTurns:
      Number.isFinite(maxHistoryTurns) && maxHistoryTurns >= 0
        ? Math.min(30, Math.floor(maxHistoryTurns))
        : 8,
    maxToolRounds:
      Number.isFinite(maxToolRounds) && maxToolRounds >= 1
        ? Math.min(12, Math.floor(maxToolRounds))
        : 6,
  };
}

export function validateAndNormalizeConfig(rawConfig) {
  if (!rawConfig || typeof rawConfig !== "object") {
    throw new Error("配置内容无效");
  }

  const feishuRaw =
    rawConfig.feishu && typeof rawConfig.feishu === "object" ? rawConfig.feishu : {};
  const feishuDomain =
    String(feishuRaw.domain || "feishu").trim().toLowerCase() === "lark"
      ? "lark"
      : "feishu";
  const feishu = {
    enabled: Boolean(feishuRaw.enabled),
    appId: feishuRaw.appId !== undefined ? String(feishuRaw.appId).trim() : "",
    appSecret:
      feishuRaw.appSecret !== undefined ? String(feishuRaw.appSecret).trim() : "",
    domain: feishuDomain,
    requireMentionInGroup:
      feishuRaw.requireMentionInGroup === undefined
        ? true
        : Boolean(feishuRaw.requireMentionInGroup),
    allowedUsers: normalizeStringList(feishuRaw.allowedUsers),
    allowedChats: normalizeStringList(feishuRaw.allowedChats),
  };

  const aiRaw = rawConfig.ai && typeof rawConfig.ai === "object" ? rawConfig.ai : {};
  const aiTemp = Number(aiRaw.temperature);
  const aiTimeout = Number(aiRaw.timeoutMs);
  const aiMaxHistory = Number(aiRaw.maxHistoryTurns);
  const aiMaxTools = Number(aiRaw.maxToolRounds);
  const ai = {
    baseUrl: String(aiRaw.baseUrl || DEFAULT_AI_BASE_URL)
      .trim()
      .replace(/\/+$/, ""),
    apiKey: aiRaw.apiKey !== undefined ? String(aiRaw.apiKey).trim() : "",
    model: String(aiRaw.model || DEFAULT_AI_MODEL).trim() || DEFAULT_AI_MODEL,
    ...(aiRaw.enableThinking !== undefined
      ? { enableThinking: Boolean(aiRaw.enableThinking) }
      : {}),
    temperature: Number.isFinite(aiTemp) && aiTemp >= 0 && aiTemp <= 2 ? aiTemp : 0.1,
    timeoutMs:
      Number.isFinite(aiTimeout) && aiTimeout >= 3000 ? Math.floor(aiTimeout) : 30000,
    maxHistoryTurns:
      Number.isFinite(aiMaxHistory) && aiMaxHistory >= 0
        ? Math.min(30, Math.floor(aiMaxHistory))
        : 8,
    maxToolRounds:
      Number.isFinite(aiMaxTools) && aiMaxTools >= 1
        ? Math.min(12, Math.floor(aiMaxTools))
        : 6,
  };

  const rawWatch = Array.isArray(rawConfig.watch) ? rawConfig.watch : [];
  if (rawWatch.length === 0 && !feishu.enabled) {
    throw new Error("未配置搜索条件 (watch)");
  }

  const normalizedWatch = rawWatch.map((search, idx) => {
    if (!search || typeof search !== "object") {
      throw new Error(`第 ${idx + 1} 条监控条件无效`);
    }
    const from = String(search.from || "").trim();
    const to = String(search.to || "").trim();
    const date = String(search.date || "").replace(/-/g, "").trim();
    if (!from || !to || !/^\d{8}$/.test(date)) {
      throw new Error(
        `第 ${idx + 1} 条监控条件不完整：from/to 不能为空且 date 需为 YYYYMMDD`
      );
    }

    const item = { from, to, date };
    if (Array.isArray(search.trains) && search.trains.length > 0) {
      item.trains = search.trains.map((train, tIdx) => {
        if (!train || !String(train.code || "").trim()) {
          throw new Error(`第 ${idx + 1} 条监控条件的第 ${tIdx + 1} 个车次缺少 code`);
        }
        const normalizedTrain = {
          code: String(train.code).trim().toUpperCase(),
        };
        if (train.from !== undefined && String(train.from).trim() !== "") {
          normalizedTrain.from = String(train.from).trim();
        }
        if (train.to !== undefined && String(train.to).trim() !== "") {
          normalizedTrain.to = String(train.to).trim();
        }
        if (Array.isArray(train.seatCategory) && train.seatCategory.length > 0) {
          normalizedTrain.seatCategory = train.seatCategory
            .map((s) => String(s).trim())
            .filter(Boolean);
        }
        normalizedTrain.checkRoundTrip = Boolean(train.checkRoundTrip);
        return normalizedTrain;
      });
    }

    if (search.filter && typeof search.filter === "object") {
      const f = {};
      if (search.filter.excludeHighSpeed) f.excludeHighSpeed = true;
      if (search.filter.startTimeMin && parseClockToMinutes(search.filter.startTimeMin) !== null) {
        f.startTimeMin = String(search.filter.startTimeMin).trim();
      }
      if (search.filter.startTimeMax && parseClockToMinutes(search.filter.startTimeMax) !== null) {
        f.startTimeMax = String(search.filter.startTimeMax).trim();
      }
      if (search.filter.arriveTimeMax && parseClockToMinutes(search.filter.arriveTimeMax) !== null) {
        f.arriveTimeMax = String(search.filter.arriveTimeMax).trim();
      }
      if (Array.isArray(search.filter.seatCategory) && search.filter.seatCategory.length > 0) {
        const seats = search.filter.seatCategory.map((s) => String(s).trim()).filter(Boolean);
        if (seats.length) f.seatCategory = seats;
      }
      if (search.filter.checkRoundTrip) f.checkRoundTrip = true;
      if (Object.keys(f).length > 0) {
        item.filter = f;
      }
    }
    return item;
  });

  const notifications = Array.isArray(rawConfig.notifications)
    ? rawConfig.notifications.filter((n) => n && typeof n === "object" && n.type)
    : [];

  const interval = Number(rawConfig.interval);
  const delay = Number(rawConfig.delay);
  const errorAlertThreshold =
    rawConfig.errorAlertThreshold === undefined
      ? 3
      : Math.max(0, Math.floor(Number(rawConfig.errorAlertThreshold) || 0));

  return {
    watch: normalizedWatch,
    notifications,
    interval: Number.isFinite(interval) && interval > 0 ? Math.max(0.5, interval) : 15,
    delay: Number.isFinite(delay) && delay >= 0 ? delay : 5,
    notifyOnChangeOnly:
      rawConfig.notifyOnChangeOnly === undefined ? true : Boolean(rawConfig.notifyOnChangeOnly),
    mergeNotifications:
      rawConfig.mergeNotifications === undefined ? true : Boolean(rawConfig.mergeNotifications),
    errorAlertThreshold,
    notifyOnStart:
      rawConfig.notifyOnStart === undefined ? true : Boolean(rawConfig.notifyOnStart),
    feishu,
    ai,
  };
}

export function formatMergedAlerts(alerts) {
  const groups = new Map();
  for (const alert of alerts) {
    const groupKey = `${alert.date}|${alert.route}`;
    if (!groups.has(groupKey)) {
      groups.set(groupKey, {
        date: alert.date,
        route: alert.route,
        items: [],
      });
    }
    groups.get(groupKey).items.push(alert);
  }

  const lines = [`发现 ${alerts.length} 趟车次有余票变动：`];
  for (const group of groups.values()) {
    lines.push("");
    lines.push(`📅 ${formatDisplayDate(group.date)} ${group.route}`);
    for (const item of group.items) {
      const timeRange =
        item.startTime && item.arriveTime
          ? ` (${item.startTime}-${item.arriveTime})`
          : "";
      const changeTag = item.prevState
        ? ` [变动: ${item.prevState} → ${item.msg}]`
        : " [新余票]";
      lines.push(
        `• ${item.code} ${item.fromName}→${item.toName}${timeRange} | ${item.msg}${changeTag}`
      );
    }
  }
  return lines.join("\n");
}

export class TicketMonitor {
  constructor(options = {}) {
    this.configPath = path.resolve(options.configPath || "config.yml");
    this.cr = options.cr || ChinaRailway;
    this.notificationRegistry = options.notificationRegistry || Notifications;
    this.sharedLarkClientProvider = options.sharedLarkClientProvider || null;
    this.config = null;
    this.notifications = [];
    this.configHistory = [];
    this.maxConfigHistory = 10;
    this.updateTimer = null;
    this.initialTimer = null;
    this.reloadDebounceTimer = null;
    this.isWatchingConfig = false;
    this.suppressNextWatchEvent = false;
    this.isChecking = false;
    this.paused = false;
    this.lastCheckAt = null;
    this.nextCheckAt = null;
    this.consecutiveErrors = 0;
    this.errorAlertSent = false;
    this.lastError = null;
    this.lastRemainState = new Map();
    this.latestSnapshot = [];
    this.onConfigReloaded = options.onConfigReloaded || null;
  }

  ensureConfigFileExists() {
    if (fs.existsSync(this.configPath)) {
      return true;
    }
    log.error(`${path.basename(this.configPath)} 不存在`);
    try {
      fs.writeFileSync(this.configPath, asset("config.example.yml"));
      log.info(`已自动创建 ${path.basename(this.configPath)}`);
      log.info("请根据需要修改后重启程序");
    } catch {
      log.error(`创建 ${path.basename(this.configPath)} 失败`);
      log.info("请自行创建后重启程序");
    }
    return false;
  }

  buildConfigSummary(cfg = this.config, notificationInstances = this.notifications) {
    let summary = "当前配置文件：\n\n";
    if (!cfg.watch || cfg.watch.length === 0) {
      summary += "（当前暂无监控任务，可在飞书中发送提醒设置给 AI 添加）\n\n";
    } else {
      for (const search of cfg.watch) {
        summary += `${formatDisplayDate(search.date)} ${search.from}→${search.to}\n`;
        if (search.trains && search.trains.length) {
          for (const train of search.trains) {
            summary +=
              "- " +
              train.code +
              " " +
              (train.from ?? "(*)") +
              "→" +
              (train.to ?? "(*)") +
              " " +
              (train.seatCategory ? train.seatCategory.join("/") : "全部席别") +
              " " +
              (train.checkRoundTrip ? "[✓]" : "[×]") +
              "查询全程票\n";
          }
        } else if (search.filter) {
          summary += `- ${describeRouteFilter(search.filter)}\n`;
        } else {
          summary += "- 全部车次\n";
        }
        summary += "\n";
      }
    }

    if (notificationInstances.length) {
      for (const n of notificationInstances) {
        summary += `已配置消息推送：${n.info.name} (${n.info.description})\n`;
      }
    } else {
      summary += "未配置消息推送\n";
    }

    summary += "\n";
    summary += `查询间隔：${cfg.interval}分钟，访问延迟：${cfg.delay}秒\n`;
    summary += `推送策略：${cfg.notifyOnChangeOnly ? "仅状态变化推送" : "每次有票推送"} / ${cfg.mergeNotifications ? "多车次合并" : "逐条推送"}`;
    if (cfg.errorAlertThreshold > 0) {
      summary += ` / 连续失败 ${cfg.errorAlertThreshold} 次告警`;
    } else {
      summary += " / 关闭报错推送";
    }
    return summary;
  }

  instantiateNotifications(notificationConfigs, fullConfig = this.config) {
    const instances = [];
    const runtimeFeishu = resolveRuntimeFeishuConfig(fullConfig || {});

    for (const cfg of notificationConfigs || []) {
      const Ctor = this.notificationRegistry[cfg.type];
      if (!Ctor) {
        log.error(`未知的通知类型：${cfg.type}`);
        continue;
      }

      let effectiveCfg = cfg;
      if (cfg.type === "LarkApp") {
        const receiveId = String(cfg.receiveId || "").trim();
        if (!receiveId) {
          log.warn(
            "飞书应用推送尚未绑定 receiveId，请在飞书中向机器人发送「把余票推送发到这里」"
          );
          continue;
        }
        const resolvedAppId = String(cfg.appId || runtimeFeishu.appId || "").trim();
        const resolvedAppSecret = String(cfg.appSecret || runtimeFeishu.appSecret || "").trim();
        const resolvedDomain = cfg.domain || runtimeFeishu.domain;
        const sharedClient =
          !cfg.appId &&
          !cfg.appSecret &&
          typeof this.sharedLarkClientProvider === "function"
            ? this.sharedLarkClientProvider()
            : null;
        effectiveCfg = {
          ...cfg,
          receiveId,
          appId: resolvedAppId,
          appSecret: resolvedAppSecret,
          domain: resolvedDomain,
          ...(sharedClient ? { client: sharedClient } : {}),
        };
      }

      try {
        instances.push(new Ctor(effectiveCfg));
      } catch (e) {
        log.error("配置消息推送时发生错误：", e);
      }
    }
    return instances;
  }

  loadConfig({ notify = true, isReload = false } = {}) {
    let rawText;
    try {
      rawText = fs.readFileSync(this.configPath, "utf8");
    } catch (err) {
      if (err.code === "ENOENT" && !isReload) {
        this.ensureConfigFileExists();
      }
      throw new Error(`读取配置文件失败：${err.message}`);
    }

    let parsed;
    try {
      parsed = yaml.load(rawText);
    } catch (err) {
      throw new Error(`解析配置文件失败：${err.message}`);
    }

    const nextConfig = validateAndNormalizeConfig(parsed);
    const nextNotifications = this.instantiateNotifications(
      nextConfig.notifications,
      nextConfig
    );

    // 仅在校验与实例化成功后再替换当前生效配置
    for (const oldNotification of this.notifications) {
      try {
        oldNotification.die();
      } catch {
        // ignore cleanup error
      }
    }
    this.config = nextConfig;
    this.notifications = nextNotifications;
    this.pruneStateForConfig();

    const summary = this.buildConfigSummary(this.config, this.notifications);
    if (!this.notifications.length) {
      log.warn("未配置消息推送");
    }
    log.line();
    log.direct(summary);
    log.line();

    if (notify && this.config.notifyOnStart) {
      this.sendMsg({
        time: time(),
        content: isReload ? `配置已热重载并生效：\n\n${summary}` : summary,
      }).then(() => {
        log.info("已尝试发送提醒，如未收到请检查配置");
      });
    }

    if (isReload && typeof this.onConfigReloaded === "function") {
      this.onConfigReloaded(this.config);
    }

    return this.config;
  }

  pruneStateForConfig() {
    if (!this.config) return;
    const validDates = new Set(this.config.watch.map((w) => w.date));
    const validCodesByDate = new Map();
    for (const w of this.config.watch) {
      if (!w.trains || !w.trains.length) {
        validCodesByDate.set(w.date, null);
      } else if (validCodesByDate.get(w.date) !== null) {
        const set = validCodesByDate.get(w.date) || new Set();
        for (const t of w.trains) set.add(t.code);
        validCodesByDate.set(w.date, set);
      }
    }

    for (const key of this.lastRemainState.keys()) {
      const [date, code] = key.split("|");
      if (!validDates.has(date)) {
        this.lastRemainState.delete(key);
        continue;
      }
      const allowedCodes = validCodesByDate.get(date);
      if (allowedCodes && !allowedCodes.has(code)) {
        this.lastRemainState.delete(key);
      }
    }
  }

  getBackupPath() {
    return `${this.configPath}.bak`;
  }

  saveConfig(nextRawConfig, { notify = false, recordHistory = true } = {}) {
    const normalized = validateAndNormalizeConfig(nextRawConfig);
    const yamlContent = yaml.dump(normalized, {
      lineWidth: 120,
      noRefs: true,
      quotingType: '"',
    });

    if (recordHistory) {
      if (this.config) {
        this.configHistory.push(structuredClone(this.config));
        if (this.configHistory.length > this.maxConfigHistory) {
          this.configHistory.splice(0, this.configHistory.length - this.maxConfigHistory);
        }
      }
      if (fs.existsSync(this.configPath)) {
        try {
          const prevYaml = fs.readFileSync(this.configPath, "utf8");
          const bakPath = this.getBackupPath();
          fs.writeFileSync(bakPath, prevYaml, { encoding: "utf8", mode: 0o600 });
          try {
            fs.chmodSync(bakPath, 0o600);
          } catch {
            // ignore on Windows
          }
        } catch (err) {
          log.warn("写入配置备份失败：", err.message || err);
        }
      }
    }

    const tmpPath = `${this.configPath}.tmp`;
    this.suppressNextWatchEvent = true;
    fs.writeFileSync(tmpPath, yamlContent, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, this.configPath);
    try {
      fs.chmodSync(this.configPath, 0o600);
    } catch {
      // Windows does not support POSIX chmod bits
    }

    this.reloadConfig({ notify });
    return this.config;
  }

  canUndoConfig() {
    return this.configHistory.length > 0 || fs.existsSync(this.getBackupPath());
  }

  undoLastConfig({ notify = false } = {}) {
    let previous = null;
    let source = "memory";

    if (this.configHistory.length > 0) {
      previous = this.configHistory.pop();
    } else {
      const bakPath = this.getBackupPath();
      if (fs.existsSync(bakPath)) {
        source = "backup_file";
        const rawBak = fs.readFileSync(bakPath, "utf8");
        previous = validateAndNormalizeConfig(yaml.load(rawBak));
        try {
          fs.unlinkSync(bakPath);
        } catch {
          // ignore cleanup failure
        }
      }
    }

    if (!previous) {
      throw new Error("当前没有可撤销的历史配置记录");
    }

    // 保留当前生效的飞书与 AI 凭据，防止撤销导致机器人断开连接
    const restored = {
      ...previous,
      feishu: this.config?.feishu ? structuredClone(this.config.feishu) : previous.feishu,
      ai: this.config?.ai ? structuredClone(this.config.ai) : previous.ai,
    };

    this.saveConfig(restored, { notify, recordHistory: false });
    return {
      source,
      config: this.config,
      summary: this.buildConfigSummary(this.config, this.notifications),
    };
  }

  getSanitizedConfig() {
    if (!this.config) return null;
    const notifications = (this.config.notifications || []).map((n) => {
      const item = { type: n.type };
      if (n.type === "LarkApp") {
        item.receiveIdType = n.receiveIdType || "chat_id";
        item.bound = Boolean(String(n.receiveId || "").trim());
      } else if (n.type === "Lark") {
        item.bound = Boolean(String(n.webhook || "").trim());
        item.hasSecret = Boolean(String(n.secret || "").trim());
      } else if (n.type === "Telegram") {
        item.bound = Boolean(n.botToken && n.chatId);
      } else if (n.type === "WechatWork") {
        item.bound = Boolean(String(n.webhook || "").trim());
      } else if (n.type === "Bark") {
        item.bound = Boolean(String(n.deviceKey || "").trim());
      } else if (n.type === "SMTP") {
        item.bound = Boolean(n.host && n.user && n.pass && n.to);
        if (n.to) item.to = n.to;
      }
      return item;
    });

    const rtAi = resolveRuntimeAiConfig(this.config);
    const rtFeishu = resolveRuntimeFeishuConfig(this.config);

    return {
      watch: structuredClone(this.config.watch),
      interval: this.config.interval,
      delay: this.config.delay,
      notifyOnChangeOnly: this.config.notifyOnChangeOnly,
      mergeNotifications: this.config.mergeNotifications,
      errorAlertThreshold: this.config.errorAlertThreshold,
      notifyOnStart: this.config.notifyOnStart,
      notifications,
      feishu: {
        enabled: rtFeishu.enabled,
        domain: rtFeishu.domain,
        requireMentionInGroup: rtFeishu.requireMentionInGroup,
        hasAllowedUsers: rtFeishu.allowedUsers.length > 0,
        hasAllowedChats: rtFeishu.allowedChats.length > 0,
      },
      ai: {
        model: rtAi.model,
        maxHistoryTurns: rtAi.maxHistoryTurns,
        maxToolRounds: rtAi.maxToolRounds,
      },
      canUndo: this.canUndoConfig(),
    };
  }

  async sendMsg(msg, targetNotifications = this.notifications) {
    const results = [];
    for (const notification of targetNotifications) {
      let payload = msg;
      if (
        notification.info.name === "飞书推送" ||
        notification.info.name === "飞书应用推送"
      ) {
        payload = `[车票监控]\n🕒 时间：${msg.time}\n📝 内容：${msg.content}`;
      } else if (notification.info.name === "Telegram推送") {
        payload = `🚄 *车票监控*\n\n🕒 *时间：* ${msg.time}\n📝 *内容：* ${msg.content}`;
      } else if (notification.info.name === "企业微信推送") {
        payload = `[车票监控]\n🕒 时间：${msg.time}\n📝 内容：${msg.content}`;
      }

      try {
        await notification.send(payload);
        results.push({
          name: notification.info.name,
          description: notification.info.description,
          ok: true,
        });
      } catch (err) {
        log.error(
          `${notification.info.name} (${notification.info.description}) 发送失败：${err}`
        );
        results.push({
          name: notification.info.name,
          description: notification.info.description,
          ok: false,
          error: err.message || String(err),
        });
      }
    }
    return results;
  }

  async testNotifications(customConfigs = null) {
    const targets = customConfigs
      ? this.instantiateNotifications(customConfigs, this.config)
      : this.notifications;
    if (!targets.length) {
      throw new Error("未配置任何有效的推送通知渠道");
    }
    try {
      return await this.sendMsg(
        {
          time: time(),
          content: "这是一条来自 CRTMonitor 的测试通知，推送通道工作正常。",
        },
        targets
      );
    } finally {
      if (customConfigs) {
        for (const t of targets) {
          try {
            t.die();
          } catch {
            // ignore
          }
        }
      }
    }
  }

  async checkRemainTickets(trainInfo, seatCategory, checkRoundTrip) {
    if (
      trainInfo.canWebBuy &&
      trainInfo.canWebBuy !== "Y" &&
      String(trainInfo.buttonTextInfo || "").includes("起售")
    ) {
      return {
        remain: false,
        msg: `尚未起售 (${trainInfo.buttonTextInfo})`,
      };
    }

    const remainTypes = [];
    let remainTotal = 0;
    for (const type of Object.keys(trainInfo.tickets)) {
      if (seatCategory !== undefined && !seatCategory.includes(type)) {
        continue;
      }
      const val = String(trainInfo.tickets[type] ?? "").trim();
      const isAvailable =
        val === "有" || (/^\d+$/.test(val) && parseInt(val, 10) > 0);
      if (isAvailable) {
        remainTypes.push(`${type} ${val}`);
        if (val === "有") {
          remainTotal += Infinity;
        } else {
          remainTotal += parseInt(val, 10);
        }
      }
    }

    if (remainTypes.length) {
      return {
        remain: true,
        total: remainTotal >= 20 ? "≥20" : remainTotal,
        msg: remainTypes.join(" / "),
      };
    }

    if (!checkRoundTrip) {
      return {
        remain: false,
        msg: "区间无票",
      };
    }

    const roundTripData = await this.cr.checkTickets(
      trainInfo.start_train_date,
      trainInfo.start_station_telecode,
      trainInfo.end_station_telecode,
      sleep(this.config.delay * 1000)
    );

    for (const row of roundTripData.data.result) {
      const roundTripInfo = this.cr.parseTrainInfo(row);
      if (
        trainInfo.station_train_code === roundTripInfo.station_train_code &&
        trainInfo.start_station_telecode === roundTripInfo.from_station_telecode &&
        trainInfo.end_station_telecode === roundTripInfo.to_station_telecode
      ) {
        const { remain: roundTripRemain, total: roundTripRemainTotal } =
          await this.checkRemainTickets(roundTripInfo, seatCategory, false);
        return {
          remain: false,
          msg: `区间无票，全程${
            roundTripRemain ? `有票 (${roundTripRemainTotal}张)` : "无票"
          }`,
        };
      }
    }

    return {
      remain: false,
      msg: "区间无票，全程未知",
    };
  }

  async evaluateTrain(search, trainInfo, seatCategory, checkRoundTrip, roundAlerts, roundSnapshot) {
    const fromName =
      (await this.cr.getStationName(trainInfo.from_station_telecode)) ||
      trainInfo.from_station_telecode;
    const toName =
      (await this.cr.getStationName(trainInfo.to_station_telecode)) ||
      trainInfo.to_station_telecode;
    const trainDescription = `${trainInfo.station_train_code} ${fromName}→${toName}`;
    const timeRange =
      trainInfo.start_time && trainInfo.arrive_time
        ? `(${trainInfo.start_time}-${trainInfo.arrive_time})`
        : "";

    let { remain, msg } = await this.checkRemainTickets(
      trainInfo,
      seatCategory,
      checkRoundTrip
    );
    msg = msg || "无剩余票";

    const displayMsg =
      !remain && seatCategory !== undefined
        ? `${seatCategory.join("/")} ${msg}`
        : msg;

    const stateKey = buildTrainStateKey(
      search.date,
      trainInfo.station_train_code,
      fromName,
      toName,
      seatCategory
    );
    const prevState = this.lastRemainState.get(stateKey) ?? null;

    let notified = false;
    if (remain) {
      if (!this.config.notifyOnChangeOnly || prevState !== msg) {
        this.lastRemainState.set(stateKey, msg);
        notified = true;
        roundAlerts.push({
          date: search.date,
          route: `${search.from}→${search.to}`,
          code: trainInfo.station_train_code,
          fromName,
          toName,
          startTime: trainInfo.start_time,
          arriveTime: trainInfo.arrive_time,
          lishi: trainInfo.lishi,
          msg,
          prevState,
        });
        log.success(
          "-",
          trainDescription,
          timeRange,
          displayMsg,
          prevState ? `(变动: ${prevState} → ${msg})` : "(新余票)"
        );
      } else {
        log.info("-", trainDescription, timeRange, displayMsg, "（状态未变化，跳过重复推送）");
      }
    } else {
      if (this.lastRemainState.has(stateKey)) {
        this.lastRemainState.delete(stateKey);
        log.info("-", trainDescription, timeRange, displayMsg, "（余票已售罄，已重置状态）");
      } else {
        log.info("-", trainDescription, timeRange, displayMsg);
      }
    }

    roundSnapshot.push({
      date: search.date,
      route: `${search.from}→${search.to}`,
      code: trainInfo.station_train_code,
      from: fromName,
      to: toName,
      startTime: trainInfo.start_time,
      arriveTime: trainInfo.arrive_time,
      lishi: trainInfo.lishi,
      seatCategory: seatCategory || null,
      remain,
      statusText: displayMsg,
      lastNotifiedState: this.lastRemainState.get(stateKey) ?? null,
      notifiedThisRound: notified,
      updatedAt: time(),
    });
  }

  async searchTickets(search, roundAlerts, roundSnapshot) {
    const targetDay = moment(search.date, "YYYYMMDD").startOf("day");
    const today = moment().startOf("day");
    const maxSaleDay = today.clone().add(14, "days");
    if (targetDay.isAfter(maxSaleDay)) {
      const openDate = targetDay.clone().subtract(14, "days").format("YYYY-MM-DD");
      const waitText = `未到预售期（将于 ${openDate} 进入15天预售）`;
      log.info(`跳过 ${formatDisplayDate(search.date)} ${search.from}→${search.to}：${waitText}`);
      const list =
        search.trains && search.trains.length
          ? search.trains
          : [
              {
                code: search.filter ? describeRouteFilter(search.filter) : "全部车次",
                seatCategory: search.filter?.seatCategory,
              },
            ];
      for (const train of list) {
        roundSnapshot.push({
          date: search.date,
          route: `${search.from}→${search.to}`,
          code: train.code,
          from: train.from || search.from,
          to: train.to || search.to,
          startTime: "-",
          arriveTime: "-",
          lishi: "-",
          seatCategory: train.seatCategory || null,
          remain: false,
          statusText: waitText,
          lastNotifiedState: null,
          notifiedThisRound: false,
          updatedAt: time(),
        });
      }
      return;
    }

    log.info(`查询 ${search.date} ${search.from}→${search.to} 车票：`);
    const fromCode = await this.cr.getStationCode(search.from);
    if (!fromCode) {
      throw new Error(`未找到出发站：${search.from}`);
    }
    const toCode = await this.cr.getStationCode(search.to);
    if (!toCode) {
      throw new Error(`未找到到达站：${search.to}`);
    }

    const data = await this.cr.checkTickets(search.date, fromCode, toCode);
    let matchedCount = 0;
    for (const row of data.data.result) {
      const trainInfo = this.cr.parseTrainInfo(row);
      if (!search.trains || !search.trains.length) {
        if (search.filter && !matchesRouteFilter(trainInfo, search.filter)) {
          continue;
        }
        matchedCount += 1;
        await this.evaluateTrain(
          search,
          trainInfo,
          search.filter?.seatCategory,
          search.filter?.checkRoundTrip ?? false,
          roundAlerts,
          roundSnapshot
        );
      } else {
        for (const train of search.trains) {
          const fromStationName =
            (await this.cr.getStationName(trainInfo.from_station_telecode)) || "";
          const toStationName =
            (await this.cr.getStationName(trainInfo.to_station_telecode)) || "";
          if (
            train.code === trainInfo.station_train_code &&
            (train.from === undefined || train.from === fromStationName) &&
            (train.to === undefined || train.to === toStationName)
          ) {
            matchedCount += 1;
            await this.evaluateTrain(
              search,
              trainInfo,
              train.seatCategory,
              train.checkRoundTrip ?? false,
              roundAlerts,
              roundSnapshot
            );
          }
        }
      }
    }
    if (matchedCount === 0) {
      log.info(`- 当前无匹配条件的车次`);
    }
  }

  async update({ force = false } = {}) {
    if (!this.config) return;
    if (this.paused && !force) return;
    if (!this.config.watch || this.config.watch.length === 0) {
      this.latestSnapshot = [];
      this.lastCheckAt = time();
      this.scheduleNextTimestamp();
      log.info("当前监控列表为空，等待通过飞书发送提醒设置");
      return;
    }
    if (this.isChecking) {
      log.warn("上一轮余票查询尚未结束，跳过本次重复触发");
      return;
    }

    this.isChecking = true;
    const roundAlerts = [];
    const roundSnapshot = [];
    log.info("开始查询余票");

    try {
      for (let i = 0; i < this.config.watch.length; i++) {
        await this.searchTickets(this.config.watch[i], roundAlerts, roundSnapshot);
        if (i < this.config.watch.length - 1 && this.config.delay > 0) {
          await sleep(this.config.delay * 1000);
        }
      }
      this.cr.clearTicketCache();
      this.latestSnapshot = roundSnapshot;
      this.lastCheckAt = time();

      if (this.errorAlertSent) {
        log.success("余票查询已恢复正常");
      }
      this.consecutiveErrors = 0;
      this.errorAlertSent = false;
      this.lastError = null;

      if (roundAlerts.length > 0) {
        if (this.config.mergeNotifications) {
          await this.sendMsg({
            time: time(),
            content: formatMergedAlerts(roundAlerts),
          });
        } else {
          for (const alert of roundAlerts) {
            const timeRange =
              alert.startTime && alert.arriveTime
                ? ` (${alert.startTime}-${alert.arriveTime})`
                : "";
            await this.sendMsg({
              time: time(),
              content: `${formatDisplayDate(alert.date)} ${alert.code} ${alert.fromName}→${alert.toName}${timeRange}\n${alert.msg}`,
            });
          }
        }
      }
    } catch (e) {
      this.consecutiveErrors += 1;
      this.lastError = {
        time: time(),
        message: e.message || String(e),
      };
      log.error(
        `查询失败（连续第 ${this.consecutiveErrors} 次）：`,
        e.message || e
      );

      const threshold = this.config.errorAlertThreshold;
      if (threshold > 0 && this.consecutiveErrors === threshold && !this.errorAlertSent) {
        this.errorAlertSent = true;
        await this.sendMsg({
          time: time(),
          content: `连续 ${this.consecutiveErrors} 次查询余票失败：${e.message || e}\n（后续相同故障不再重复推送，恢复正常后重置）`,
        });
      }
    } finally {
      this.isChecking = false;
      this.scheduleNextTimestamp();
      log.info("余票查询完成");
      log.line();
    }
  }

  scheduleNextTimestamp() {
    if (this.paused || !this.config || !this.updateTimer) {
      this.nextCheckAt = null;
      return;
    }
    const nextMs = Date.now() + this.config.interval * 60 * 1000;
    this.nextCheckAt = new Date(nextMs).toISOString();
  }

  clearTimers() {
    if (this.updateTimer) {
      clearInterval(this.updateTimer);
      this.updateTimer = null;
    }
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    this.nextCheckAt = null;
  }

  startMonitoring({ initialDelayMs = 5000 } = {}) {
    this.clearTimers();
    if (this.paused) {
      log.info("监控当前处于暂停状态");
      return;
    }
    log.info(`${Math.round(initialDelayMs / 1000)}秒后开始首次查询，按 Ctrl+C 中止`);
    this.updateTimer = setInterval(
      () => this.update(),
      this.config.interval * 60 * 1000
    );
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      this.update();
    }, initialDelayMs);
    this.nextCheckAt = new Date(Date.now() + initialDelayMs).toISOString();
  }

  setPaused(paused) {
    this.paused = Boolean(paused);
    if (this.paused) {
      this.clearTimers();
      log.info("监控已暂停");
    } else {
      log.info("监控已恢复");
      this.startMonitoring({ initialDelayMs: 1000 });
    }
  }

  resetDedupState() {
    const size = this.lastRemainState.size;
    this.lastRemainState.clear();
    log.info(`已清空余票去重状态缓存（共 ${size} 条）`);
    return size;
  }

  reloadConfig({ notify = true } = {}) {
    log.info("检测到配置文件变化，正在重新加载...");
    try {
      this.loadConfig({ notify, isReload: true });
      if (!this.paused) {
        this.startMonitoring({ initialDelayMs: 2000 });
      }
      log.info("配置文件重新加载完成");
    } catch (err) {
      log.error("重新加载配置文件失败（继续沿用旧配置运行）：", err.message || err);
    }
  }

  watchConfigFile() {
    if (this.isWatchingConfig) return;
    try {
      fs.watchFile(this.configPath, { interval: 1000 }, (curr, prev) => {
        if (curr.mtimeMs > prev.mtimeMs) {
          if (this.suppressNextWatchEvent) {
            this.suppressNextWatchEvent = false;
            return;
          }
          if (this.reloadDebounceTimer) {
            clearTimeout(this.reloadDebounceTimer);
          }
          this.reloadDebounceTimer = setTimeout(() => {
            this.reloadDebounceTimer = null;
            this.reloadConfig({ notify: true });
          }, 500);
        }
      });
      this.isWatchingConfig = true;
      log.info(`已启用配置文件热重载监控 (${path.basename(this.configPath)})`);
    } catch (err) {
      log.warn("启用配置文件监控失败：", err);
    }
  }

  stop() {
    this.clearTimers();
    if (this.reloadDebounceTimer) {
      clearTimeout(this.reloadDebounceTimer);
      this.reloadDebounceTimer = null;
    }
    if (this.isWatchingConfig) {
      fs.unwatchFile(this.configPath);
      this.isWatchingConfig = false;
    }
    for (const notification of this.notifications) {
      try {
        notification.die();
      } catch {
        // ignore
      }
    }
  }

  getStatus() {
    return {
      running: !this.paused,
      paused: this.paused,
      isChecking: this.isChecking,
      lastCheckAt: this.lastCheckAt,
      nextCheckAt: this.nextCheckAt,
      consecutiveErrors: this.consecutiveErrors,
      errorAlertSent: this.errorAlertSent,
      lastError: this.lastError,
      dedupStateCount: this.lastRemainState.size,
      interval: this.config?.interval ?? 15,
      delay: this.config?.delay ?? 5,
      notifyOnChangeOnly: this.config?.notifyOnChangeOnly ?? true,
      mergeNotifications: this.config?.mergeNotifications ?? true,
      errorAlertThreshold: this.config?.errorAlertThreshold ?? 3,
      notificationCount: this.notifications.length,
      notificationChannels: this.notifications.map((n) => ({
        name: n.info.name,
        description: n.info.description,
      })),
      snapshot: this.latestSnapshot,
      logs: getRecentLogs(120),
    };
  }
}
