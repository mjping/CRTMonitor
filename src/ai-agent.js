import moment from "moment";
import {
  VALID_SEAT_CATEGORIES,
  describeRouteFilter,
  formatDisplayDate,
  matchesRouteFilter,
  parseClockToMinutes,
  resolveRuntimeAiConfig,
  validateAndNormalizeConfig,
} from "./monitor.js";
import { log } from "./utils.js";

const VALID_SEAT_SET = new Set(VALID_SEAT_CATEGORIES);
const SEAT_ALIAS_MAP = new Map([
  ["动卧", "软卧"],
  ["一等卧", "软卧"],
  ["二等卧", "硬卧"],
  ["二等", "二等座"],
  ["一等", "一等座"],
  ["商务", "商务座"],
  ["特等", "特等座"],
  ["高软", "高级软卧"],
]);

const WEEKDAY_CN = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

export function getChinaNow(nowDate = new Date()) {
  const formatter = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = {};
  for (const part of formatter.formatToParts(nowDate)) {
    if (part.type !== "literal") {
      parts[part.type] = part.value;
    }
  }
  const ymd = `${parts.year}${parts.month}${parts.day}`;
  const isoDate = `${parts.year}-${parts.month}-${parts.day}`;
  const weekdayIdx = moment(isoDate, "YYYY-MM-DD").day();
  return {
    ymd,
    isoDate,
    timeText: `${parts.hour}:${parts.minute}:${parts.second}`,
    weekday: WEEKDAY_CN[weekdayIdx] || "",
  };
}

export async function normalizeStationName(cr, rawName) {
  const trimmed = String(rawName || "").trim();
  if (!trimmed) {
    return { ok: false, original: trimmed, error: "站名不能为空" };
  }

  const exactCode = await cr.getStationCode(trimmed);
  if (exactCode) {
    return { ok: true, name: trimmed, code: exactCode, corrected: false };
  }

  const stripped = trimmed.replace(/[市站]+$/, "");
  if (stripped && stripped !== trimmed) {
    const strippedCode = await cr.getStationCode(stripped);
    if (strippedCode) {
      return {
        ok: true,
        name: stripped,
        code: strippedCode,
        corrected: true,
        original: trimmed,
      };
    }
  }

  return {
    ok: false,
    original: trimmed,
    error: `12306 站点库中未找到「${trimmed}」，请使用标准站名或城市名（如「北京」「上海虹桥」「深圳北」）`,
  };
}

function normalizeSeatList(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) {
    return { seats: undefined, corrections: [] };
  }
  const seats = [];
  const corrections = [];
  for (const raw of rawList) {
    const s = String(raw || "").trim();
    if (!s) continue;
    if (VALID_SEAT_SET.has(s)) {
      if (!seats.includes(s)) seats.push(s);
      continue;
    }
    const alias = SEAT_ALIAS_MAP.get(s);
    if (alias) {
      if (!seats.includes(alias)) seats.push(alias);
      corrections.push(`席别「${s}」已自动映射为「${alias}」`);
      continue;
    }
    throw new Error(
      `不支持的席别「${s}」。可选席别：${VALID_SEAT_CATEGORIES.slice(0, 12).join("、")}`
    );
  }
  return { seats: seats.length ? seats : undefined, corrections };
}

export async function validateAndResolveWatchItems(items, cr, todayYmd) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("items 不能为空");
  }

  const normalizedItems = [];
  const corrections = [];
  const warnings = [];
  const todayMoment = moment(todayYmd, "YYYYMMDD").startOf("day");
  const maxPresaleMoment = todayMoment.clone().add(14, "days");

  for (let i = 0; i < items.length; i++) {
    const raw = items[i];
    if (!raw || typeof raw !== "object") {
      throw new Error(`第 ${i + 1} 条监控项格式无效`);
    }

    const fromRes = await normalizeStationName(cr, raw.from);
    if (!fromRes.ok) throw new Error(`第 ${i + 1} 条出发地无效：${fromRes.error}`);
    if (fromRes.corrected) {
      corrections.push(`出发站「${fromRes.original}」已规范为「${fromRes.name}」`);
    }

    const toRes = await normalizeStationName(cr, raw.to);
    if (!toRes.ok) throw new Error(`第 ${i + 1} 条目的地无效：${toRes.error}`);
    if (toRes.corrected) {
      corrections.push(`到达站「${toRes.original}」已规范为「${toRes.name}」`);
    }

    const date = String(raw.date || "").replace(/-/g, "").trim();
    if (!/^\d{8}$/.test(date) || !moment(date, "YYYYMMDD", true).isValid()) {
      throw new Error(`第 ${i + 1} 条日期「${raw.date}」无效，需为合法的 YYYYMMDD 格式`);
    }

    const targetMoment = moment(date, "YYYYMMDD").startOf("day");
    if (targetMoment.isBefore(todayMoment)) {
      throw new Error(
        `第 ${i + 1} 条日期 ${formatDisplayDate(date)} 早于今天 (${formatDisplayDate(todayYmd)})，无法监控过去车次`
      );
    }
    if (targetMoment.isAfter(maxPresaleMoment)) {
      const openDate = targetMoment.clone().subtract(14, "days").format("YYYY-MM-DD");
      warnings.push(
        `${formatDisplayDate(date)} ${fromRes.name}→${toRes.name} 尚未进入 15 天预售期，程序已保存并将在 ${openDate} 起自动开始查询`
      );
    }

    const item = {
      from: fromRes.name,
      to: toRes.name,
      date,
    };

    if (Array.isArray(raw.trains) && raw.trains.length > 0) {
      item.trains = [];
      for (const t of raw.trains) {
        const code = String(t?.code || "").trim().toUpperCase();
        if (!code) {
          throw new Error(`第 ${i + 1} 条存在缺少车次号 code 的车次`);
        }
        const nt = { code };
        if (t.from !== undefined && String(t.from).trim() !== "") {
          const tf = await normalizeStationName(cr, t.from);
          if (!tf.ok) throw new Error(`车次 ${code} 出发站无效：${tf.error}`);
          if (tf.corrected) {
            corrections.push(`车次 ${code} 出发站「${tf.original}」已规范为「${tf.name}」`);
          }
          nt.from = tf.name;
        }
        if (t.to !== undefined && String(t.to).trim() !== "") {
          const tt = await normalizeStationName(cr, t.to);
          if (!tt.ok) throw new Error(`车次 ${code} 到达站无效：${tt.error}`);
          if (tt.corrected) {
            corrections.push(`车次 ${code} 到达站「${tt.original}」已规范为「${tt.name}」`);
          }
          nt.to = tt.name;
        }
        if (Array.isArray(t.seatCategory) && t.seatCategory.length > 0) {
          const seatRes = normalizeSeatList(t.seatCategory);
          if (seatRes.seats) nt.seatCategory = seatRes.seats;
          corrections.push(...seatRes.corrections);
        }
        nt.checkRoundTrip = Boolean(t.checkRoundTrip);
        item.trains.push(nt);
      }
    }

    if (raw.filter && typeof raw.filter === "object") {
      const f = {};
      if (raw.filter.excludeHighSpeed) f.excludeHighSpeed = true;
      for (const field of ["startTimeMin", "startTimeMax", "arriveTimeMax"]) {
        if (raw.filter[field] !== undefined && String(raw.filter[field]).trim() !== "") {
          const val = String(raw.filter[field]).trim();
          if (parseClockToMinutes(val) === null) {
            throw new Error(`筛选条件 ${field} 时间「${val}」无效，需为 HH:mm（如 09:00）`);
          }
          const [h, m] = val.split(":");
          f[field] = `${h.padStart(2, "0")}:${m}`;
        }
      }
      if (Array.isArray(raw.filter.seatCategory) && raw.filter.seatCategory.length > 0) {
        const seatRes = normalizeSeatList(raw.filter.seatCategory);
        if (seatRes.seats) f.seatCategory = seatRes.seats;
        corrections.push(...seatRes.corrections);
      }
      if (raw.filter.checkRoundTrip) f.checkRoundTrip = true;
      if (Object.keys(f).length > 0) {
        item.filter = f;
      }
    }

    normalizedItems.push(item);
  }

  return { normalizedItems, corrections, warnings };
}

function mergeWatchAdd(existingWatch, itemsToAdd) {
  const next = structuredClone(existingWatch);
  for (const incoming of itemsToAdd) {
    // 若同日期同区间且双方都使用指定 trains，合并车次避免重复路线条目
    if (incoming.trains?.length && !incoming.filter) {
      const existingIdx = next.findIndex(
        (w) =>
          w.date === incoming.date &&
          w.from === incoming.from &&
          w.to === incoming.to &&
          Array.isArray(w.trains) &&
          w.trains.length > 0 &&
          !w.filter
      );
      if (existingIdx !== -1) {
        const target = next[existingIdx];
        for (const train of incoming.trains) {
          const tIdx = target.trains.findIndex(
            (t) =>
              t.code === train.code &&
              (t.from || "") === (train.from || "") &&
              (t.to || "") === (train.to || "")
          );
          if (tIdx !== -1) {
            target.trains[tIdx] = train;
          } else {
            target.trains.push(train);
          }
        }
        continue;
      }
    }
    next.push(incoming);
  }
  return next;
}

function matchesWatchCriteria(item, match) {
  if (!match || typeof match !== "object") return false;
  if (match.date) {
    const normalizedDate = String(match.date).replace(/-/g, "").trim();
    if (item.date !== normalizedDate) return false;
  }
  if (match.from && item.from !== String(match.from).trim()) return false;
  if (match.to && item.to !== String(match.to).trim()) return false;
  if (match.trainCode) {
    const code = String(match.trainCode).trim().toUpperCase();
    if (!Array.isArray(item.trains) || !item.trains.some((t) => t.code === code)) {
      return false;
    }
  }
  return Boolean(match.date || match.from || match.to || match.trainCode);
}

function isLocalBaseUrl(baseUrl) {
  try {
    const u = new URL(baseUrl);
    return ["localhost", "127.0.0.1", "::1", "host.docker.internal"].includes(u.hostname);
  } catch {
    return false;
  }
}

export class AIAssistant {
  constructor(monitor, options = {}) {
    this.monitor = monitor;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.nowProvider = options.nowProvider || (() => new Date());
    this.env = options.env || process.env;
  }

  getRuntimeConfig() {
    return resolveRuntimeAiConfig(this.monitor.config, this.env);
  }

  buildSystemPrompt() {
    const now = getChinaNow(this.nowProvider());
    return [
      "你是 CRTMonitor（12306 余票监控程序）的飞书 AI 配置助手。",
      `当前北京时间：${now.isoDate}（${now.weekday}）${now.timeText}，日期编号：${now.ymd}。`,
      "",
      "你的职责：",
      "1. 理解用户的自然语言指令，帮助查看或修改 12306 余票监控配置（config.yml），也可实时查询 12306 车次余票、查看运行状态、控制监控启停/立即查询/清空去重缓存、绑定飞书应用推送目标、撤销上一次配置修改。",
      "2. 修改 watch 配置前，先调用 get_current_config 了解现有任务，避免误删用户其他已有监控项。",
      "3. 正确区分两种监控方式：",
      "   - 用户指定具体车次号（如 G2、K123、Z229）→ 使用 trains 列表；",
      "   - 用户描述范围/规则（如「非高铁」「9点后发车」「22点前当日到达」「所有硬卧」「自动兜住加开临客」）→ 使用 filter 动态筛选，不填 trains。",
      `4. 合法的 12306 席别名称：${VALID_SEAT_CATEGORIES.slice(0, 12).join("、")}。`,
      "5. 相对日期（今天、明天、后天、下周五等）必须根据当前北京时间精准换算为 YYYYMMDD。",
      "6. 严禁编造 12306 车次号或余票结果；涉及查询余票必须调用 query_12306_trains。",
      "7. 成功修改配置后，用简洁清晰的中文回复：本次改动了什么、当前生效的监控概览（如有自动站名纠正或未到预售期提示一并说明），并提示「如需恢复上一版，回复『撤销』即可」。",
      "8. 回复面向飞书手机/桌面端阅读，简洁明了，避免冗长代码块。",
    ].join("\n");
  }

  getToolDefinitions() {
    const watchItemSchema = {
      type: "object",
      properties: {
        from: { type: "string", description: "出发城市或车站名，如「深圳」「上海」「北京」" },
        to: { type: "string", description: "到达城市或车站名，如「株洲」「北京南」" },
        date: { type: "string", description: "出发日期，格式 YYYYMMDD，例如 20261231" },
        trains: {
          type: "array",
          description: "方式一：指定具体车次列表（与 filter 二选一）",
          items: {
            type: "object",
            properties: {
              code: { type: "string", description: "车次号，如 G2、Z229、K123" },
              from: { type: "string", description: "可选，限定具体出发站，如「深圳东」" },
              to: { type: "string", description: "可选，限定具体到达站，如「北京南」" },
              seatCategory: {
                type: "array",
                items: { type: "string", enum: VALID_SEAT_CATEGORIES },
                description: "可选，限定席别列表",
              },
              checkRoundTrip: {
                type: "boolean",
                description: "可选，无票时是否查询全程余票，默认 false",
              },
            },
            required: ["code"],
          },
        },
        filter: {
          type: "object",
          description: "方式二：动态筛选该日该路线全部符合条件的车次（不填 trains 时使用）",
          properties: {
            excludeHighSpeed: { type: "boolean", description: "是否排除高铁/城际 (G/T/C)" },
            startTimeMin: { type: "string", description: "最早发车时间 HH:mm，如 09:00" },
            startTimeMax: { type: "string", description: "最晚发车时间 HH:mm，如 18:00" },
            arriveTimeMax: {
              type: "string",
              description: "当日最晚到达时间 HH:mm（自动排除次日到达），如 22:00",
            },
            seatCategory: {
              type: "array",
              items: { type: "string", enum: VALID_SEAT_CATEGORIES },
              description: "限定席别列表",
            },
            checkRoundTrip: { type: "boolean", description: "无票时是否查询全程票" },
          },
        },
      },
      required: ["from", "to", "date"],
    };

    return [
      {
        type: "function",
        function: {
          name: "get_current_config",
          description: "获取当前生效的脱敏监控配置（watch 列表、查询间隔、推送策略及通道状态）",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "get_monitor_status",
          description: "获取当前监控运行状态（是否暂停、上次/下次查询时间、报错计数及最近一次查票快照）",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "validate_station",
          description: "校验一个或多个站名是否存在于 12306 站点库",
          parameters: {
            type: "object",
            properties: {
              names: {
                type: "array",
                items: { type: "string" },
                description: "要校验的车站/城市名列表",
              },
            },
            required: ["names"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "query_12306_trains",
          description: "实时查询 12306 指定日期、出发地、目的地的车次与余票信息（仅支持 0~15 天内）",
          parameters: {
            type: "object",
            properties: {
              date: { type: "string", description: "日期 YYYYMMDD" },
              from: { type: "string", description: "出发站或城市" },
              to: { type: "string", description: "到达站或城市" },
              excludeHighSpeed: { type: "boolean", description: "可选：排除高铁/城际" },
              startTimeMin: { type: "string", description: "可选：最早发车时间 HH:mm" },
              startTimeMax: { type: "string", description: "可选：最晚发车时间 HH:mm" },
              arriveTimeMax: { type: "string", description: "可选：当日最晚到达时间 HH:mm" },
              seatCategory: {
                type: "array",
                items: { type: "string", enum: VALID_SEAT_CATEGORIES },
                description: "可选：仅展示或筛选指定席别",
              },
              onlyAvailable: { type: "boolean", description: "可选：仅返回当前有票车次" },
            },
            required: ["date", "from", "to"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "update_watch_config",
          description:
            "修改 watch 监控任务列表，自动校验 12306 站点和席别、备份旧配置、写入 config.yml 并热重载生效",
          parameters: {
            type: "object",
            properties: {
              action: {
                type: "string",
                enum: ["add", "update", "remove", "replace", "clear"],
                description:
                  "add=新增(同日期区间指定车次自动合并)；update=更新匹配项；remove=删除匹配项或某车次；replace=整体替换watch列表；clear=清空全部监控",
              },
              index: {
                type: "integer",
                description: "可选，用于 update/remove 指定 watch 数组 0-based 下标",
              },
              match: {
                type: "object",
                description: "可选，用于 update/remove 按条件定位要操作的监控项",
                properties: {
                  date: { type: "string" },
                  from: { type: "string" },
                  to: { type: "string" },
                  trainCode: {
                    type: "string",
                    description: "remove 时若指定车次号，则只删除该路线下的此车次",
                  },
                },
              },
              items: {
                type: "array",
                items: watchItemSchema,
                description: "add / update / replace 时提供的新监控项数组",
              },
            },
            required: ["action"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "update_monitor_settings",
          description: "修改监控全局策略参数（刷新间隔、访问延迟、仅变化推送、合并推送、报错告警阈值等）并热重载",
          parameters: {
            type: "object",
            properties: {
              interval: { type: "number", description: "查询间隔（分钟，最小 0.5）" },
              delay: { type: "number", description: "多路线间访问延迟（秒，最小 0）" },
              notifyOnChangeOnly: { type: "boolean", description: "是否仅在余票状态变化时推送" },
              mergeNotifications: { type: "boolean", description: "是否合并同轮多趟有票车次" },
              errorAlertThreshold: {
                type: "integer",
                description: "连续失败多少次推送报错告警（0 表示关闭）",
              },
              notifyOnStart: { type: "boolean", description: "启动或热重载时是否推送配置摘要" },
            },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "control_monitor",
          description: "控制监控程序运行状态：暂停、恢复、立即查询一次、清空余票去重缓存、发送测试推送",
          parameters: {
            type: "object",
            properties: {
              command: {
                type: "string",
                enum: ["pause", "resume", "check_now", "reset_dedup", "test_notify"],
              },
            },
            required: ["command"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "bind_feishu_notify_chat",
          description: "将当前飞书私聊或群聊绑定为飞书应用(LarkApp)的余票推送目标，并写入 config.yml",
          parameters: {
            type: "object",
            properties: {
              targetType: {
                type: "string",
                enum: ["chat", "user"],
                description: "chat=推送到当前聊天会话(默认，群聊/私聊均适用)；user=私聊推送给当前发消息用户",
              },
            },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "undo_last_config",
          description: "撤销上一次对 config.yml 的配置修改，恢复到上一版配置并热重载",
          parameters: { type: "object", properties: {} },
        },
      },
    ];
  }

  async executeTool(name, args = {}, context = {}) {
    const now = getChinaNow(this.nowProvider());

    if (name === "get_current_config") {
      return {
        ok: true,
        config: this.monitor.getSanitizedConfig(),
        summary: this.monitor.buildConfigSummary(),
      };
    }

    if (name === "get_monitor_status") {
      const status = this.monitor.getStatus();
      const snapshot = status.snapshot || [];
      return {
        ok: true,
        running: status.running,
        paused: status.paused,
        isChecking: status.isChecking,
        lastCheckAt: status.lastCheckAt,
        nextCheckAt: status.nextCheckAt,
        consecutiveErrors: status.consecutiveErrors,
        lastError: status.lastError,
        dedupStateCount: status.dedupStateCount,
        interval: status.interval,
        notificationChannels: status.notificationChannels,
        snapshotTotal: snapshot.length,
        snapshot: snapshot.slice(0, 40),
      };
    }

    if (name === "validate_station") {
      const names = Array.isArray(args.names) ? args.names : [];
      const results = [];
      for (const n of names) {
        results.push(await normalizeStationName(this.monitor.cr, n));
      }
      return { ok: true, results };
    }

    if (name === "query_12306_trains") {
      const fromRes = await normalizeStationName(this.monitor.cr, args.from);
      if (!fromRes.ok) return { ok: false, error: fromRes.error };
      const toRes = await normalizeStationName(this.monitor.cr, args.to);
      if (!toRes.ok) return { ok: false, error: toRes.error };

      const date = String(args.date || "").replace(/-/g, "").trim();
      if (!/^\d{8}$/.test(date)) {
        return { ok: false, error: "日期格式无效，需为 YYYYMMDD" };
      }

      const seatRes = normalizeSeatList(args.seatCategory);
      const filterObj = {};
      if (args.excludeHighSpeed) filterObj.excludeHighSpeed = true;
      if (args.startTimeMin) filterObj.startTimeMin = args.startTimeMin;
      if (args.startTimeMax) filterObj.startTimeMax = args.startTimeMax;
      if (args.arriveTimeMax) filterObj.arriveTimeMax = args.arriveTimeMax;

      const allTrains = await this.monitor.cr.queryTrains(date, fromRes.name, toRes.name, {
        bypassCache: true,
      });

      const filtered = [];
      for (const train of allTrains) {
        const pseudoTrainInfo = {
          station_train_code: train.code,
          start_time: train.startTime,
          arrive_time: train.arriveTime,
          lishi: train.lishi,
        };
        if (Object.keys(filterObj).length && !matchesRouteFilter(pseudoTrainInfo, filterObj)) {
          continue;
        }

        const relevantTickets = {};
        let hasAvailable = false;
        for (const [seatName, val] of Object.entries(train.tickets || {})) {
          if (seatRes.seats && !seatRes.seats.includes(seatName)) continue;
          const v = String(val ?? "").trim();
          if (!v || v === "--") continue;
          relevantTickets[seatName] = v;
          if (v === "有" || (/^\d+$/.test(v) && parseInt(v, 10) > 0)) {
            hasAvailable = true;
          }
        }

        if (args.onlyAvailable && !hasAvailable) continue;
        filtered.push({
          code: train.code,
          from: train.from,
          to: train.to,
          startTime: train.startTime,
          arriveTime: train.arriveTime,
          lishi: train.lishi,
          buttonTextInfo: train.buttonTextInfo,
          hasAvailable,
          tickets: relevantTickets,
        });
      }

      return {
        ok: true,
        date: formatDisplayDate(date),
        route: `${fromRes.name}→${toRes.name}`,
        corrections: [
          ...(fromRes.corrected ? [`${fromRes.original}→${fromRes.name}`] : []),
          ...(toRes.corrected ? [`${toRes.original}→${toRes.name}`] : []),
          ...seatRes.corrections,
        ],
        totalMatched: filtered.length,
        truncated: filtered.length > 25,
        trains: filtered.slice(0, 25),
      };
    }

    if (name === "update_watch_config") {
      const action = String(args.action || "").trim();
      const currentWatch = structuredClone(this.monitor.config?.watch || []);
      let nextWatch = currentWatch;
      let corrections = [];
      let warnings = [];

      if (action === "add") {
        const validated = await validateAndResolveWatchItems(
          args.items,
          this.monitor.cr,
          now.ymd
        );
        corrections = validated.corrections;
        warnings = validated.warnings;
        nextWatch = mergeWatchAdd(currentWatch, validated.normalizedItems);
      } else if (action === "replace") {
        const validated = await validateAndResolveWatchItems(
          args.items,
          this.monitor.cr,
          now.ymd
        );
        corrections = validated.corrections;
        warnings = validated.warnings;
        nextWatch = validated.normalizedItems;
      } else if (action === "update") {
        const validated = await validateAndResolveWatchItems(
          args.items,
          this.monitor.cr,
          now.ymd
        );
        corrections = validated.corrections;
        warnings = validated.warnings;
        let targetIdx = -1;
        if (Number.isInteger(args.index) && args.index >= 0 && args.index < currentWatch.length) {
          targetIdx = args.index;
        } else if (args.match) {
          targetIdx = currentWatch.findIndex((item) => matchesWatchCriteria(item, args.match));
        }
        if (targetIdx === -1) {
          return { ok: false, error: "未找到需要更新的监控项，请先调用 get_current_config 确认列表" };
        }
        nextWatch = [...currentWatch];
        nextWatch[targetIdx] = validated.normalizedItems[0];
      } else if (action === "remove") {
        if (Number.isInteger(args.index)) {
          if (args.index < 0 || args.index >= currentWatch.length) {
            return { ok: false, error: `下标 ${args.index} 超出范围（当前共 ${currentWatch.length} 条）` };
          }
          if (args.match?.trainCode && Array.isArray(currentWatch[args.index].trains)) {
            const code = String(args.match.trainCode).trim().toUpperCase();
            const remaining = currentWatch[args.index].trains.filter((t) => t.code !== code);
            if (remaining.length > 0) {
              nextWatch = [...currentWatch];
              nextWatch[args.index] = { ...currentWatch[args.index], trains: remaining };
            } else {
              nextWatch = currentWatch.filter((_, idx) => idx !== args.index);
            }
          } else {
            nextWatch = currentWatch.filter((_, idx) => idx !== args.index);
          }
        } else if (args.match) {
          let removedAny = false;
          const trainCode = args.match.trainCode
            ? String(args.match.trainCode).trim().toUpperCase()
            : null;
          nextWatch = [];
          for (const item of currentWatch) {
            if (!matchesWatchCriteria(item, args.match)) {
              nextWatch.push(item);
              continue;
            }
            removedAny = true;
            if (trainCode && Array.isArray(item.trains) && item.trains.length > 1) {
              const remaining = item.trains.filter((t) => t.code !== trainCode);
              if (remaining.length > 0) {
                nextWatch.push({ ...item, trains: remaining });
              }
            }
          }
          if (!removedAny) {
            return { ok: false, error: "未找到符合删除条件的监控项" };
          }
        } else {
          return { ok: false, error: "remove 操作需提供 index 或 match 条件" };
        }
      } else if (action === "clear") {
        nextWatch = [];
      } else {
        return { ok: false, error: `不支持的 action：${action}` };
      }

      // 合并时严格保留原 config 的 notifications / feishu / ai / 策略字段
      const nextRawConfig = {
        ...structuredClone(this.monitor.config),
        watch: nextWatch,
      };
      validateAndNormalizeConfig(nextRawConfig);
      this.monitor.saveConfig(nextRawConfig, { notify: false });

      return {
        ok: true,
        action,
        watchCount: this.monitor.config.watch.length,
        corrections,
        warnings,
        summary: this.monitor.buildConfigSummary(),
      };
    }

    if (name === "update_monitor_settings") {
      const nextRawConfig = structuredClone(this.monitor.config);
      const updatedFields = [];

      if (args.interval !== undefined) {
        const v = Number(args.interval);
        if (!Number.isFinite(v) || v < 0.5) {
          return { ok: false, error: "interval 必须是 >= 0.5 的数字（单位：分钟）" };
        }
        nextRawConfig.interval = v;
        updatedFields.push(`interval=${v}分钟`);
      }
      if (args.delay !== undefined) {
        const v = Number(args.delay);
        if (!Number.isFinite(v) || v < 0) {
          return { ok: false, error: "delay 必须是 >= 0 的数字（单位：秒）" };
        }
        nextRawConfig.delay = v;
        updatedFields.push(`delay=${v}秒`);
      }
      if (args.notifyOnChangeOnly !== undefined) {
        nextRawConfig.notifyOnChangeOnly = Boolean(args.notifyOnChangeOnly);
        updatedFields.push(`notifyOnChangeOnly=${nextRawConfig.notifyOnChangeOnly}`);
      }
      if (args.mergeNotifications !== undefined) {
        nextRawConfig.mergeNotifications = Boolean(args.mergeNotifications);
        updatedFields.push(`mergeNotifications=${nextRawConfig.mergeNotifications}`);
      }
      if (args.errorAlertThreshold !== undefined) {
        const v = Math.floor(Number(args.errorAlertThreshold));
        if (!Number.isFinite(v) || v < 0) {
          return { ok: false, error: "errorAlertThreshold 必须是 >= 0 的整数" };
        }
        nextRawConfig.errorAlertThreshold = v;
        updatedFields.push(`errorAlertThreshold=${v}`);
      }
      if (args.notifyOnStart !== undefined) {
        nextRawConfig.notifyOnStart = Boolean(args.notifyOnStart);
        updatedFields.push(`notifyOnStart=${nextRawConfig.notifyOnStart}`);
      }

      if (updatedFields.length === 0) {
        return { ok: false, error: "未提供任何要修改的参数" };
      }

      this.monitor.saveConfig(nextRawConfig, { notify: false });
      return {
        ok: true,
        updatedFields,
        summary: this.monitor.buildConfigSummary(),
      };
    }

    if (name === "control_monitor") {
      const cmd = String(args.command || "").trim();
      if (cmd === "pause") {
        this.monitor.setPaused(true);
        return { ok: true, command: cmd, message: "监控已暂停" };
      }
      if (cmd === "resume") {
        this.monitor.setPaused(false);
        return { ok: true, command: cmd, message: "监控已恢复" };
      }
      if (cmd === "check_now") {
        await this.monitor.update({ force: true });
        const status = this.monitor.getStatus();
        return {
          ok: true,
          command: cmd,
          lastCheckAt: status.lastCheckAt,
          snapshotCount: status.snapshot.length,
          snapshot: status.snapshot.slice(0, 30),
        };
      }
      if (cmd === "reset_dedup") {
        const cleared = this.monitor.resetDedupState();
        return { ok: true, command: cmd, cleared, message: `已清空 ${cleared} 条余票去重缓存` };
      }
      if (cmd === "test_notify") {
        const results = await this.monitor.testNotifications();
        return { ok: results.every((r) => r.ok), command: cmd, results };
      }
      return { ok: false, error: `未知控制指令：${cmd}` };
    }

    if (name === "bind_feishu_notify_chat") {
      const targetType = args.targetType === "user" ? "user" : "chat";
      const receiveIdType = targetType === "user" ? "open_id" : "chat_id";
      const receiveId = targetType === "user" ? context.openId : context.chatId;
      if (!receiveId) {
        return {
          ok: false,
          error: `当前会话上下文中缺少 ${receiveIdType}，无法自动绑定`,
        };
      }

      const nextRawConfig = structuredClone(this.monitor.config);
      const nextNotifications = Array.isArray(nextRawConfig.notifications)
        ? [...nextRawConfig.notifications]
        : [];
      const existingIdx = nextNotifications.findIndex((n) => n.type === "LarkApp");
      const newEntry = {
        ...(existingIdx !== -1 ? nextNotifications[existingIdx] : {}),
        type: "LarkApp",
        receiveIdType,
        receiveId,
      };
      if (existingIdx !== -1) {
        nextNotifications[existingIdx] = newEntry;
      } else {
        nextNotifications.push(newEntry);
      }
      nextRawConfig.notifications = nextNotifications;
      this.monitor.saveConfig(nextRawConfig, { notify: false });

      return {
        ok: true,
        receiveIdType,
        bound: true,
        message: `已将当前${targetType === "user" ? "用户私聊" : "飞书会话"}设为飞书应用余票推送目标`,
        summary: this.monitor.buildConfigSummary(),
      };
    }

    if (name === "undo_last_config") {
      const res = this.monitor.undoLastConfig({ notify: false });
      return {
        ok: true,
        source: res.source,
        summary: res.summary,
      };
    }

    return { ok: false, error: `未知工具：${name}` };
  }

  async callCompletion(aiCfg, messages, tools) {
    const endpoint = `${aiCfg.baseUrl}/chat/completions`;
    const headers = {
      "Content-Type": "application/json",
    };
    if (aiCfg.apiKey) {
      headers.Authorization = `Bearer ${aiCfg.apiKey}`;
    }

    const body = {
      model: aiCfg.model,
      messages,
      temperature: aiCfg.temperature,
    };
    const isDashScope = /dashscope(-intl)?\.aliyuncs\.com/i.test(aiCfg.baseUrl);
    if (aiCfg.enableThinking !== undefined) {
      body.enable_thinking = Boolean(aiCfg.enableThinking);
    } else if (isDashScope && /^qwen3/i.test(aiCfg.model)) {
      // Qwen3.x / qwen3.8-flash 默认开启深度思考；在飞书工具助手场景默认关闭以降低延迟和消耗
      body.enable_thinking = false;
    }

    if (tools && tools.length > 0) {
      body.tools = tools;
      body.tool_choice = "auto";
    }

    const response = await this.fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(aiCfg.timeoutMs),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(`AI 接口返回 HTTP ${response.status}: ${errText.slice(0, 300)}`);
    }

    const data = await response.json();
    const message = data?.choices?.[0]?.message;
    if (!message) {
      throw new Error("AI 接口返回格式异常：缺少 choices[0].message");
    }
    return message;
  }

  sanitizeAssistantText(text) {
    return String(text || "")
      .replace(/<think>[\s\S]*?<\/think>\s*/gi, "")
      .trim();
  }

  async chat(userText, context = {}) {
    const aiCfg = this.getRuntimeConfig();
    if (!aiCfg.apiKey && !isLocalBaseUrl(aiCfg.baseUrl)) {
      return {
        reply:
          "AI 尚未配置 apiKey，请在 config.yml 的 ai.apiKey 中填写，或通过环境变量 AI_API_KEY / DASHSCOPE_API_KEY 注入后重试。",
        history: context.history || [],
        toolCallsExecuted: [],
      };
    }

    const prevHistory = Array.isArray(context.history) ? context.history : [];
    const tools = this.getToolDefinitions();
    const messages = [
      { role: "system", content: this.buildSystemPrompt() },
      ...prevHistory,
      { role: "user", content: userText },
    ];

    const toolCallsExecuted = [];
    let finalReply = "";

    for (let round = 0; round < aiCfg.maxToolRounds; round++) {
      const assistantMsg = await this.callCompletion(aiCfg, messages, tools);
      const toolCalls = Array.isArray(assistantMsg.tool_calls) ? assistantMsg.tool_calls : [];

      if (toolCalls.length === 0) {
        finalReply = this.sanitizeAssistantText(assistantMsg.content);
        break;
      }

      const assistantTurn = {
        role: "assistant",
        content: assistantMsg.content ?? null,
        tool_calls: toolCalls,
      };
      if (assistantMsg.reasoning_content !== undefined) {
        assistantTurn.reasoning_content = assistantMsg.reasoning_content;
      }
      messages.push(assistantTurn);

      for (const tc of toolCalls) {
        const fnName = tc?.function?.name || "";
        let fnArgs = {};
        let parseError = null;
        try {
          fnArgs = tc?.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch (err) {
          parseError = err;
          log.warn(`AI 工具 ${fnName} 参数 JSON 解析失败：`, err.message);
        }

        let toolResult;
        if (parseError) {
          toolResult = {
            ok: false,
            error: `工具参数 JSON 解析失败 (${parseError.message})，请严格按 JSON Schema 重新输出合法 JSON 参数。`,
          };
        } else {
          try {
            toolResult = await this.executeTool(fnName, fnArgs, context);
          } catch (err) {
            toolResult = { ok: false, error: err.message || String(err) };
          }
        }

        toolCallsExecuted.push({ name: fnName, ok: Boolean(toolResult?.ok) });
        messages.push({
          role: "tool",
          tool_call_id: tc.id || `${fnName}_${round}`,
          content: JSON.stringify(toolResult),
        });
      }
    }

    if (!finalReply) {
      // 工具轮次耗尽，做一次无工具总结调用
      try {
        const summaryMsg = await this.callCompletion(aiCfg, messages, []);
        finalReply = this.sanitizeAssistantText(summaryMsg.content);
      } catch {
        // ignore fallback error
      }
    }

    if (!finalReply) {
      finalReply =
        toolCallsExecuted.length > 0
          ? `已完成相关操作，当前配置如下：\n\n${this.monitor.buildConfigSummary()}`
          : "我暂时没有生成有效回复，请换一种说法再试一次。";
    }

    const maxEntries = Math.max(0, aiCfg.maxHistoryTurns * 2);
    const nextHistory =
      maxEntries === 0
        ? []
        : [
            ...prevHistory,
            { role: "user", content: userText },
            { role: "assistant", content: finalReply },
          ].slice(-maxEntries);

    return {
      reply: finalReply,
      history: nextHistory,
      toolCallsExecuted,
    };
  }
}
