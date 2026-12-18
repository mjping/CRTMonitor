import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import {
  TicketMonitor,
  formatMergedAlerts,
  resolveRuntimeAiConfig,
  validateAndNormalizeConfig,
} from "../src/monitor.js";
import { Notifications } from "../src/notifications.js";

function buildMockRow({
  code,
  fromCode = "SZQ",
  toCode = "ZZQ",
  startTime = "08:00",
  arriveTime = "17:30",
  lishi = "09:30",
  buttonTextInfo = "预订",
  canWebBuy = "Y",
  yw = "无",
  rw = "无",
  ze = "",
}) {
  const arr = new Array(59).fill("");
  arr[1] = buttonTextInfo;
  arr[3] = code;
  arr[4] = fromCode;
  arr[5] = toCode;
  arr[6] = fromCode;
  arr[7] = toCode;
  arr[8] = startTime;
  arr[9] = arriveTime;
  arr[10] = lishi;
  arr[11] = canWebBuy;
  arr[13] = "20261231";
  arr[23] = rw;
  arr[28] = yw;
  arr[30] = ze;
  return arr.join("|");
}

function createFakeCR(rounds) {
  let roundIdx = 0;
  const stationMap = {
    SZQ: "深圳",
    BJQ: "深圳东",
    ZZQ: "株洲",
  };
  const codeMap = {
    深圳: "SZQ",
    深圳东: "BJQ",
    株洲: "ZZQ",
  };
  return {
    async getStationCode(name) {
      return codeMap[name];
    },
    async getStationName(code) {
      return stationMap[code];
    },
    async checkTickets() {
      const next = rounds[Math.min(roundIdx, rounds.length - 1)];
      roundIdx += 1;
      if (next instanceof Error) throw next;
      return { status: true, data: { result: next } };
    },
    async queryTrains(date, from, to) {
      const rows = rounds[0] instanceof Error ? [] : rounds[0];
      return rows.map((row) => {
        const info = this.parseTrainInfo(row);
        return {
          code: info.station_train_code,
          from: stationMap[info.from_station_telecode] || info.from_station_telecode,
          to: stationMap[info.to_station_telecode] || info.to_station_telecode,
          startTime: info.start_time,
          arriveTime: info.arrive_time,
          lishi: info.lishi,
          buttonTextInfo: info.buttonTextInfo,
          canWebBuy: info.canWebBuy,
          seatTypes: info.seat_types,
          tickets: info.tickets,
        };
      });
    },
    parseTrainInfo(row) {
      const arr = row.split("|");
      return {
        buttonTextInfo: arr[1],
        station_train_code: arr[3],
        start_station_telecode: arr[4],
        end_station_telecode: arr[5],
        from_station_telecode: arr[6],
        to_station_telecode: arr[7],
        start_time: arr[8],
        arrive_time: arr[9],
        lishi: arr[10],
        canWebBuy: arr[11],
        start_train_date: arr[13],
        seat_types: arr[35],
        tickets: {
          软卧: arr[23],
          硬卧: arr[28],
          二等座: arr[30],
        },
      };
    },
    clearTicketCache() {},
  };
}

function createMemoryNotificationRegistry(sentMessages) {
  return {
    Lark: class MockLark {
      constructor(cfg) {
        this.info = { name: "飞书推送", description: "mock.feishu.cn" };
        this.config = cfg;
      }
      async send(msg) {
        sentMessages.push(msg);
      }
      die() {}
    },
  };
}

function writeTempConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crtm-test-"));
  const cfgPath = path.join(dir, "config.yml");
  fs.writeFileSync(cfgPath, yaml.dump(obj), "utf8");
  return { dir, cfgPath };
}

test("state-change dedup and merged multi-train alerts", async () => {
  const sent = [];
  const rounds = [
    // Round 1: both sold out -> 0 alerts
    [
      buildMockRow({ code: "V1348", fromCode: "SZQ", yw: "无" }),
      buildMockRow({ code: "V932", fromCode: "BJQ", startTime: "11:47", arriveTime: "20:43", yw: "无" }),
    ],
    // Round 2: both become available -> 1 merged alert with both trains
    [
      buildMockRow({ code: "V1348", fromCode: "SZQ", yw: "有" }),
      buildMockRow({ code: "V932", fromCode: "BJQ", startTime: "11:47", arriveTime: "20:43", yw: "有" }),
    ],
    // Round 3: unchanged -> 0 alerts (no spam!)
    [
      buildMockRow({ code: "V1348", fromCode: "SZQ", yw: "有" }),
      buildMockRow({ code: "V932", fromCode: "BJQ", startTime: "11:47", arriveTime: "20:43", yw: "有" }),
    ],
    // Round 4: V932 changes from 有 to 3 -> 1 alert only for V932
    [
      buildMockRow({ code: "V1348", fromCode: "SZQ", yw: "有" }),
      buildMockRow({ code: "V932", fromCode: "BJQ", startTime: "11:47", arriveTime: "20:43", yw: "3" }),
    ],
    // Round 5: V932 sells out -> 0 alerts (quietly resets state)
    [
      buildMockRow({ code: "V1348", fromCode: "SZQ", yw: "有" }),
      buildMockRow({ code: "V932", fromCode: "BJQ", startTime: "11:47", arriveTime: "20:43", yw: "无" }),
    ],
    // Round 6: V932 gets 1 ticket again -> 1 alert for V932
    [
      buildMockRow({ code: "V1348", fromCode: "SZQ", yw: "有" }),
      buildMockRow({ code: "V932", fromCode: "BJQ", startTime: "11:47", arriveTime: "20:43", yw: "1" }),
    ],
  ];

  const { dir, cfgPath } = writeTempConfig({
    watch: [
      {
        from: "深圳",
        to: "株洲",
        date: "20261231",
        trains: [
          { code: "V1348", seatCategory: ["硬卧"] },
          { code: "V932", seatCategory: ["硬卧"] },
        ],
      },
    ],
    notifications: [{ type: "Lark", webhook: "https://open.feishu.cn/open-apis/bot/v2/hook/test" }],
    interval: 2,
    delay: 0,
    notifyOnStart: false,
  });

  try {
    const monitor = new TicketMonitor({
      configPath: cfgPath,
      cr: createFakeCR(rounds),
      notificationRegistry: createMemoryNotificationRegistry(sent),
    });
    monitor.loadConfig({ notify: false });

    await monitor.update(); // Round 1
    assert.equal(sent.length, 0);

    await monitor.update(); // Round 2
    assert.equal(sent.length, 1);
    assert.match(sent[0], /发现 2 趟车次有余票变动/);
    assert.match(sent[0], /V1348 深圳→株洲 \(08:00-17:30\) \| 硬卧 有 \[新余票\]/);
    assert.match(sent[0], /V932 深圳东→株洲 \(11:47-20:43\) \| 硬卧 有 \[新余票\]/);

    await monitor.update(); // Round 3 (unchanged -> skipped)
    assert.equal(sent.length, 1);

    await monitor.update(); // Round 4 (V932 有 -> 3)
    assert.equal(sent.length, 2);
    assert.match(sent[1], /发现 1 趟车次有余票变动/);
    assert.match(sent[1], /V932.*\[变动: 硬卧 有 → 硬卧 3\]/);
    assert.doesNotMatch(sent[1], /V1348/);

    await monitor.update(); // Round 5 (V932 sold out -> quiet reset)
    assert.equal(sent.length, 2);

    await monitor.update(); // Round 6 (V932 back with 1 ticket -> alert again)
    assert.equal(sent.length, 3);
    assert.match(sent[2], /V932.*硬卧 1 \[新余票\]/);

    monitor.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("consecutive error throttling suppresses transient failures and resets on recovery", async () => {
  const sent = [];
  const rounds = [
    new Error("timeout 1"),
    new Error("timeout 2"),
    new Error("timeout 3"),
    new Error("timeout 4"),
    [buildMockRow({ code: "V1348", yw: "无" })], // recovery
    new Error("timeout 5"),
    new Error("timeout 6"),
    new Error("timeout 7"),
  ];

  const { dir, cfgPath } = writeTempConfig({
    watch: [{ from: "深圳", to: "株洲", date: "20261231", trains: [{ code: "V1348", seatCategory: ["硬卧"] }] }],
    notifications: [{ type: "Lark", webhook: "https://open.feishu.cn/open-apis/bot/v2/hook/test" }],
    interval: 2,
    delay: 0,
    errorAlertThreshold: 3,
    notifyOnStart: false,
  });

  try {
    const monitor = new TicketMonitor({
      configPath: cfgPath,
      cr: createFakeCR(rounds),
      notificationRegistry: createMemoryNotificationRegistry(sent),
    });
    monitor.loadConfig({ notify: false });

    await monitor.update(); // err 1 -> suppressed
    await monitor.update(); // err 2 -> suppressed
    assert.equal(sent.length, 0);

    await monitor.update(); // err 3 -> alert!
    assert.equal(sent.length, 1);
    assert.match(sent[0], /连续 3 次查询余票失败/);

    await monitor.update(); // err 4 -> no repeat spam
    assert.equal(sent.length, 1);

    await monitor.update(); // recovery -> resets error counter
    assert.equal(monitor.consecutiveErrors, 0);

    await monitor.update(); // err 1
    await monitor.update(); // err 2
    assert.equal(sent.length, 1);

    await monitor.update(); // err 3 -> alerts again
    assert.equal(sent.length, 2);

    monitor.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid hot-reload keeps previous valid config active", () => {
  const sent = [];
  const { dir, cfgPath } = writeTempConfig({
    watch: [{ from: "深圳", to: "株洲", date: "20261231", trains: [{ code: "V1348", seatCategory: ["硬卧"] }] }],
    notifications: [],
    interval: 3,
    delay: 0,
    notifyOnStart: false,
  });

  try {
    const monitor = new TicketMonitor({
      configPath: cfgPath,
      cr: createFakeCR([[]]),
      notificationRegistry: createMemoryNotificationRegistry(sent),
    });
    monitor.loadConfig({ notify: false });
    assert.equal(monitor.config.interval, 3);

    fs.writeFileSync(cfgPath, "watch: [invalid: yaml: :::", "utf8");
    monitor.reloadConfig({ notify: false });
    assert.equal(monitor.config.interval, 3);
    assert.equal(monitor.config.watch[0].trains[0].code, "V1348");
    monitor.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("config normalization strips legacy web block, defaults to qwen3.8-flash, allows empty watch under Feishu, supports rollback, and LarkApp reuses app credentials", async () => {
  // Legacy web field ignored; empty watch allowed when feishu.enabled = true
  const normalized = validateAndNormalizeConfig({
    watch: [],
    feishu: { enabled: true, appId: "cli_abc", appSecret: "sec_xyz" },
    web: { enabled: true, port: 18306, password: "old" },
  });
  assert.equal("web" in normalized, false);
  assert.deepEqual(normalized.watch, []);
  assert.equal(normalized.ai.model, "qwen3.8-flash");
  assert.equal(normalized.ai.baseUrl, "https://dashscope.aliyuncs.com/compatible-mode/v1");

  // Empty watch rejected when feishu.enabled = false
  assert.throws(
    () => validateAndNormalizeConfig({ watch: [], feishu: { enabled: false } }),
    /未配置搜索条件/
  );

  // Env fallback works at runtime without writing secrets to disk
  const rtAi = resolveRuntimeAiConfig(normalized, {
    DASHSCOPE_API_KEY: "sk-env-only-secret",
  });
  assert.equal(rtAi.apiKey, "sk-env-only-secret");

  const { dir, cfgPath } = writeTempConfig({
    watch: [{ from: "深圳", to: "株洲", date: "20261231", trains: [{ code: "V1348", seatCategory: ["硬卧"] }] }],
    notifications: [
      { type: "LarkApp", receiveIdType: "chat_id", receiveId: "oc_target_chat" },
    ],
    interval: 2,
    delay: 0,
    notifyOnStart: false,
    feishu: { enabled: true, appId: "cli_app", appSecret: "sec_app" },
    ai: { apiKey: "", model: "qwen3.8-flash" },
  });

  const sentAppPayloads = [];
  const fakeLarkClient = {
    im: {
      v1: {
        message: {
          async create(req) {
            sentAppPayloads.push(req);
            return { code: 0 };
          },
        },
      },
    },
  };

  try {
    const monitor = new TicketMonitor({
      configPath: cfgPath,
      cr: createFakeCR([[buildMockRow({ code: "V1348", fromCode: "SZQ", yw: "有" })]]),
      notificationRegistry: Notifications,
      sharedLarkClientProvider: () => fakeLarkClient,
    });
    monitor.loadConfig({ notify: false });
    assert.equal(monitor.notifications.length, 1);
    assert.equal(monitor.notifications[0].info.name, "飞书应用推送");

    await monitor.update();
    assert.equal(sentAppPayloads.length, 1);
    assert.equal(sentAppPayloads[0].params.receive_id_type, "chat_id");
    assert.equal(sentAppPayloads[0].data.receive_id, "oc_target_chat");
    assert.match(JSON.parse(sentAppPayloads[0].data.content).text, /V1348/);

    // Save updated config creates .bak and does not leak env vars onto disk
    monitor.saveConfig({ ...monitor.config, interval: 7 }, { notify: false });
    assert.equal(monitor.config.interval, 7);
    assert.equal(fs.existsSync(`${cfgPath}.bak`), true);
    const savedDiskText = fs.readFileSync(cfgPath, "utf8");
    assert.doesNotMatch(savedDiskText, /sk-env-only-secret/);

    // Fresh monitor instance can still undo from .bak after process restart
    monitor.stop();
    const restartedMonitor = new TicketMonitor({
      configPath: cfgPath,
      cr: createFakeCR([[]]),
      notificationRegistry: Notifications,
      sharedLarkClientProvider: () => fakeLarkClient,
    });
    restartedMonitor.loadConfig({ notify: false });
    assert.equal(restartedMonitor.config.interval, 7);

    const undoRes = restartedMonitor.undoLastConfig({ notify: false });
    assert.equal(undoRes.source, "backup_file");
    assert.equal(restartedMonitor.config.interval, 2);

    // Format helper sanity check
    const mergedText = formatMergedAlerts([
      {
        date: "20261231",
        route: "深圳→株洲",
        code: "V1348",
        fromName: "深圳",
        toName: "株洲",
        startTime: "08:00",
        arriveTime: "17:30",
        msg: "硬卧 有",
        prevState: null,
      },
    ]);
    assert.match(mergedText, /2026-12-31 深圳→株洲/);

    restartedMonitor.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("presale waiting and unreleased '*' tickets do not trigger false alerts or errors", async () => {
  const sent = [];
  const futureDate = new Date(Date.now() + 20 * 86400000);
  const futureYmd = `${futureDate.getFullYear()}${String(futureDate.getMonth() + 1).padStart(2, "0")}${String(futureDate.getDate()).padStart(2, "0")}`;

  const rounds = [
    [
      buildMockRow({
        code: "V535",
        fromCode: "ZZQ",
        toCode: "BJQ",
        startTime: "08:45",
        arriveTime: "18:01",
        buttonTextInfo: "16点45分起售",
        canWebBuy: "IS_TIME_NOT_BUY",
        yw: "*",
      }),
      buildMockRow({
        code: "Z229",
        fromCode: "ZZQ",
        toCode: "BJQ",
        startTime: "10:47",
        arriveTime: "19:19",
        buttonTextInfo: "预订",
        canWebBuy: "Y",
        yw: "*",
      }),
    ],
  ];

  const { dir, cfgPath } = writeTempConfig({
    watch: [
      {
        from: "株洲",
        to: "深圳",
        date: futureYmd,
        trains: [{ code: "V535", seatCategory: ["硬卧"] }],
      },
      {
        from: "株洲",
        to: "深圳",
        date: "20261231",
        trains: [
          { code: "V535", seatCategory: ["硬卧"] },
          { code: "Z229", seatCategory: ["硬卧"] },
        ],
      },
    ],
    notifications: [{ type: "Lark", webhook: "https://open.feishu.cn/open-apis/bot/v2/hook/test" }],
    interval: 2,
    delay: 0,
    notifyOnStart: false,
  });

  try {
    const monitor = new TicketMonitor({
      configPath: cfgPath,
      cr: createFakeCR(rounds),
      notificationRegistry: createMemoryNotificationRegistry(sent),
    });
    monitor.loadConfig({ notify: false });
    await monitor.update();

    assert.equal(sent.length, 0);
    assert.equal(monitor.consecutiveErrors, 0);
    assert.equal(monitor.latestSnapshot.length, 3);
    assert.match(monitor.latestSnapshot[0].statusText, /未到预售期/);
    assert.match(monitor.latestSnapshot[1].statusText, /尚未起售/);
    assert.equal(monitor.latestSnapshot[2].remain, false);
    monitor.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("route-level dynamic filter matches qualifying regular and holiday trains while excluding high-speed, early, suspended, and next-day trains", async () => {
  const sent = [];
  const rounds = [
    [
      // High-speed -> excluded
      buildMockRow({ code: "G1164", fromCode: "ZZQ", toCode: "SZQ", startTime: "10:00", arriveTime: "13:05", lishi: "03:05", yw: "有" }),
      // Too early (< 09:00) -> excluded
      buildMockRow({ code: "V535", fromCode: "ZZQ", toCode: "BJQ", startTime: "08:45", arriveTime: "18:01", lishi: "09:16", yw: "有" }),
      // Suspended (24:00) -> excluded
      buildMockRow({ code: "V485", fromCode: "ZZQ", toCode: "SZQ", startTime: "24:00", arriveTime: "24:00", lishi: "99:59", yw: "有" }),
      // Regular qualifying train -> MATCH
      buildMockRow({ code: "V1347", fromCode: "ZZQ", toCode: "SZQ", startTime: "10:28", arriveTime: "20:06", lishi: "09:38", yw: "有" }),
      // Newly added holiday train -> MATCH
      buildMockRow({ code: "K4199", fromCode: "ZZQ", toCode: "BJQ", startTime: "11:15", arriveTime: "21:40", lishi: "10:25", yw: "8" }),
      // Next-day arrival (21:51 -> 06:33 next day) -> excluded despite 06:33 < 22:00!
      buildMockRow({ code: "V3209", fromCode: "ZZQ", toCode: "BJQ", startTime: "21:51", arriveTime: "06:33", lishi: "08:42", yw: "有" }),
    ],
  ];

  const { dir, cfgPath } = writeTempConfig({
    watch: [
      {
        from: "株洲",
        to: "深圳",
        date: "20261231",
        filter: {
          excludeHighSpeed: true,
          startTimeMin: "09:00",
          arriveTimeMax: "22:00",
          seatCategory: ["硬卧"],
        },
      },
    ],
    notifications: [{ type: "Lark", webhook: "https://open.feishu.cn/open-apis/bot/v2/hook/test" }],
    interval: 2,
    delay: 0,
    notifyOnStart: false,
  });

  try {
    const monitor = new TicketMonitor({
      configPath: cfgPath,
      cr: createFakeCR(rounds),
      notificationRegistry: createMemoryNotificationRegistry(sent),
    });
    monitor.loadConfig({ notify: false });
    await monitor.update();

    assert.equal(sent.length, 1);
    assert.match(sent[0], /发现 2 趟车次有余票变动/);
    assert.match(sent[0], /V1347/);
    assert.match(sent[0], /K4199/);
    assert.doesNotMatch(sent[0], /G1164|V535|V485|V3209/);
    assert.equal(monitor.latestSnapshot.length, 2);
    monitor.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
