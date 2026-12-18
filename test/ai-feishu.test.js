import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import { TicketMonitor } from "../src/monitor.js";
import { AIAssistant } from "../src/ai-agent.js";
import { FeishuBotServer, extractTextFromFeishuContent } from "../src/feishu-bot.js";

function buildMockRow({
  code,
  fromCode = "SZQ",
  toCode = "ZZQ",
  startTime = "09:30",
  arriveTime = "18:30",
  lishi = "09:00",
  buttonTextInfo = "预订",
  canWebBuy = "Y",
  yw = "有",
  rw = "无",
  ze = "有",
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

function createFakeCR(rows = []) {
  const stationMap = {
    SZQ: "深圳",
    BJQ: "深圳东",
    ZZQ: "株洲",
    BJP: "北京",
    VNP: "北京南",
    SHH: "上海",
    AOH: "上海虹桥",
  };
  const codeMap = {
    深圳: "SZQ",
    深圳东: "BJQ",
    株洲: "ZZQ",
    北京: "BJP",
    北京南: "VNP",
    上海: "SHH",
    上海虹桥: "AOH",
  };
  return {
    async getStationCode(name) {
      return codeMap[name];
    },
    async getStationName(code) {
      return stationMap[code];
    },
    async checkTickets() {
      return { status: true, data: { result: rows } };
    },
    async queryTrains() {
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

function writeTempConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crtm-ai-test-"));
  const cfgPath = path.join(dir, "config.yml");
  fs.writeFileSync(cfgPath, yaml.dump(obj), "utf8");
  return { dir, cfgPath };
}

function createScriptedFetch(scriptedResponses) {
  const requests = [];
  let idx = 0;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, headers: init.headers, body });
    const handler = scriptedResponses[Math.min(idx, scriptedResponses.length - 1)];
    idx += 1;
    const result = typeof handler === "function" ? await handler(body, requests.length) : handler;
    return {
      ok: result.status ? result.status >= 200 && result.status < 300 : true,
      status: result.status || 200,
      async json() {
        return result.json;
      },
      async text() {
        return JSON.stringify(result.json ?? result.text ?? "");
      },
    };
  };
  return { fetchImpl, requests };
}

function createMockFeishuSdk() {
  const replies = [];
  const created = [];
  let registeredHandler = null;
  let wsStarts = 0;
  let wsCloses = 0;

  const client = {
    async request() {
      return { bot: { open_id: "ou_bot_self" } };
    },
    im: {
      v1: {
        message: {
          async reply(req) {
            replies.push(req);
            return { code: 0, data: { message_id: `om_reply_${replies.length}` } };
          },
          async create(req) {
            created.push(req);
            return { code: 0, data: { message_id: `om_create_${created.length}` } };
          },
        },
      },
    },
  };

  class MockEventDispatcher {
    constructor() {
      this.handlers = {};
    }
    register(map) {
      Object.assign(this.handlers, map);
      return this;
    }
  }

  const wsClient = {
    async start({ eventDispatcher }) {
      wsStarts += 1;
      registeredHandler = eventDispatcher.handlers["im.message.receive_v1"];
    },
    close() {
      wsCloses += 1;
    },
  };

  const sdk = {
    Domain: { Feishu: 0, Lark: 1 },
    LoggerLevel: { warn: 2 },
    EventDispatcher: MockEventDispatcher,
    Client: class {
      constructor() {
        return client;
      }
    },
    WSClient: class {
      constructor() {
        return wsClient;
      }
    },
  };

  return {
    sdk,
    client,
    wsClient,
    replies,
    created,
    emitMessage(eventData) {
      assert.ok(registeredHandler, "im.message.receive_v1 handler should be registered");
      return registeredHandler(eventData);
    },
    getStats() {
      return { wsStarts, wsCloses };
    },
  };
}

test("AIAssistant updates watch config via qwen3.8-flash tool calling, normalizes stations/seats, and redacts all secrets", async () => {
  const { dir, cfgPath } = writeTempConfig({
    watch: [
      {
        from: "上海",
        to: "北京",
        date: "20261231",
        trains: [{ code: "G2", seatCategory: ["二等座"] }],
      },
    ],
    notifications: [
      {
        type: "Lark",
        webhook: "https://open.feishu.cn/open-apis/bot/v2/hook/SUPER_SECRET_WEBHOOK",
        secret: "SUPER_SECRET_SIGN_KEY",
      },
    ],
    interval: 2,
    delay: 0,
    notifyOnStart: false,
    feishu: {
      enabled: true,
      appId: "cli_test_app_id",
      appSecret: "SUPER_SECRET_FEISHU_APP_SECRET",
    },
    ai: {
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      apiKey: "sk-SUPER_SECRET_QWEN_KEY",
      model: "qwen3.8-flash",
    },
  });

  const { fetchImpl, requests } = createScriptedFetch([
    // Turn 1: inspect existing config
    {
      json: {
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "get_current_config", arguments: "{}" },
                },
              ],
            },
          },
        ],
      },
    },
    // Turn 2: add new route with slightly non-standard station & seat alias ("北京市" -> "北京", "动卧" -> "软卧")
    {
      json: {
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              reasoning_content: "internal reasoning preserved",
              tool_calls: [
                {
                  id: "call_2",
                  type: "function",
                  function: {
                    name: "update_watch_config",
                    arguments: JSON.stringify({
                      action: "add",
                      items: [
                        {
                          from: "深圳市",
                          to: "株洲站",
                          date: "2026-12-20",
                          filter: {
                            excludeHighSpeed: true,
                            startTimeMin: "9:00",
                            arriveTimeMax: "22:00",
                            seatCategory: ["动卧", "硬卧"],
                          },
                        },
                      ],
                    }),
                  },
                },
              ],
            },
          },
        ],
      },
    },
    // Turn 3: final response (with leaked <think> tag that should be stripped)
    {
      json: {
        choices: [
          {
            message: {
              role: "assistant",
              content: "<think>checking summary</think>\n已为你新增 2026-12-20 深圳→株洲 的非高铁监控，回复「撤销」可回滚。",
            },
          },
        ],
      },
    },
  ]);

  try {
    const monitor = new TicketMonitor({
      configPath: cfgPath,
      cr: createFakeCR([]),
      notificationRegistry: {
        Lark: class {
          constructor() {
            this.info = { name: "飞书推送", description: "mock" };
          }
          async send() {}
          die() {}
        },
      },
    });
    monitor.loadConfig({ notify: false });

    const assistant = new AIAssistant(monitor, {
      fetchImpl,
      nowProvider: () => new Date("2026-12-18T10:00:00+08:00"),
    });

    const res = await assistant.chat("帮我监控后天深圳到株洲 9点后非高铁动卧和硬卧");
    assert.equal(res.reply, "已为你新增 2026-12-20 深圳→株洲 的非高铁监控，回复「撤销」可回滚。");
    assert.equal(requests.length, 3);

    // DashScope qwen3.8-flash automatically sets enable_thinking: false by default
    assert.equal(requests[0].url, "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions");
    assert.equal(requests[0].body.model, "qwen3.8-flash");
    assert.equal(requests[0].body.enable_thinking, false);

    // Verify reasoning_content was preserved in turn 3 messages
    const turn2AssistantMsg = requests[2].body.messages.find(
      (m) => m.role === "assistant" && m.reasoning_content
    );
    assert.equal(turn2AssistantMsg.reasoning_content, "internal reasoning preserved");

    // Verify ZERO secrets were ever sent to LLM in tool responses
    const serializedRequests = JSON.stringify(requests.map((r) => r.body));
    assert.doesNotMatch(serializedRequests, /SUPER_SECRET_WEBHOOK/);
    assert.doesNotMatch(serializedRequests, /SUPER_SECRET_SIGN_KEY/);
    assert.doesNotMatch(serializedRequests, /SUPER_SECRET_FEISHU_APP_SECRET/);
    assert.doesNotMatch(serializedRequests, /SUPER_SECRET_QWEN_KEY/);

    // Verify config.yml on disk was updated & hot-reloaded while preserving secrets and existing watch
    assert.equal(monitor.config.watch.length, 2);
    assert.equal(monitor.config.watch[0].trains[0].code, "G2");
    assert.equal(monitor.config.watch[1].from, "深圳");
    assert.equal(monitor.config.watch[1].to, "株洲");
    assert.equal(monitor.config.watch[1].date, "20261220");
    assert.deepEqual(monitor.config.watch[1].filter, {
      excludeHighSpeed: true,
      startTimeMin: "09:00",
      arriveTimeMax: "22:00",
      seatCategory: ["软卧", "硬卧"],
    });
    assert.equal(monitor.config.ai.apiKey, "sk-SUPER_SECRET_QWEN_KEY");
    assert.equal(monitor.config.feishu.appSecret, "SUPER_SECRET_FEISHU_APP_SECRET");
    assert.equal(monitor.config.notifications[0].secret, "SUPER_SECRET_SIGN_KEY");

    monitor.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AIAssistant handles malformed tool JSON self-repair, live 12306 query, settings, monitor control, chat binding, and undo", async () => {
  const { dir, cfgPath } = writeTempConfig({
    watch: [],
    notifications: [],
    interval: 5,
    delay: 0,
    notifyOnStart: false,
    feishu: {
      enabled: true,
      appId: "cli_app",
      appSecret: "sec_app",
    },
    ai: {
      apiKey: "sk-test",
      model: "qwen3.8-flash",
    },
  });

  const rows = [
    buildMockRow({ code: "G100", fromCode: "SZQ", toCode: "ZZQ", startTime: "10:00", arriveTime: "13:00", lishi: "03:00", ze: "有", yw: "" }),
    buildMockRow({ code: "K4199", fromCode: "SZQ", toCode: "ZZQ", startTime: "10:30", arriveTime: "19:30", lishi: "09:00", yw: "6", ze: "" }),
  ];

  const { fetchImpl, requests } = createScriptedFetch([
    // Malformed JSON triggers self-repair message back to model
    {
      json: {
        choices: [
          {
            message: {
              role: "assistant",
              tool_calls: [
                {
                  id: "bad_1",
                  type: "function",
                  function: { name: "update_monitor_settings", arguments: "{invalid json" },
                },
              ],
            },
          },
        ],
      },
    },
    // Model self-repairs and calls valid JSON
    {
      json: {
        choices: [
          {
            message: {
              role: "assistant",
              tool_calls: [
                {
                  id: "good_1",
                  type: "function",
                  function: {
                    name: "update_monitor_settings",
                    arguments: JSON.stringify({ interval: 3, notifyOnChangeOnly: false }),
                  },
                },
              ],
            },
          },
        ],
      },
    },
    {
      json: {
        choices: [{ message: { role: "assistant", content: "已将查询间隔调整为 3 分钟。" } }],
      },
    },
  ]);

  try {
    const mockSdk = createMockFeishuSdk();
    const monitor = new TicketMonitor({
      configPath: cfgPath,
      cr: createFakeCR(rows),
      sharedLarkClientProvider: () => mockSdk.client,
    });
    monitor.loadConfig({ notify: false });

    const assistant = new AIAssistant(monitor, {
      fetchImpl,
      nowProvider: () => new Date("2026-12-18T10:00:00+08:00"),
    });

    // 1. Self-repair test
    const chatRes = await assistant.chat("把查询间隔改成3分钟，每次有票都提醒");
    assert.equal(chatRes.reply, "已将查询间隔调整为 3 分钟。");
    assert.equal(monitor.config.interval, 3);
    assert.equal(monitor.config.notifyOnChangeOnly, false);
    const badToolResp = requests[1].body.messages.find((m) => m.tool_call_id === "bad_1");
    assert.match(badToolResp.content, /JSON 解析失败/);

    // 2. Live 12306 query excludes high-speed G100 and returns K4199
    const queryRes = await assistant.executeTool("query_12306_trains", {
      date: "20261231",
      from: "深圳",
      to: "株洲",
      excludeHighSpeed: true,
      seatCategory: ["硬卧"],
    });
    assert.equal(queryRes.ok, true);
    assert.equal(queryRes.totalMatched, 1);
    assert.equal(queryRes.trains[0].code, "K4199");
    assert.equal(queryRes.trains[0].tickets["硬卧"], "6");

    // 3. Bind current Feishu chat as LarkApp notification target (uses trusted context, not LLM args)
    const bindRes = await assistant.executeTool(
      "bind_feishu_notify_chat",
      { targetType: "chat" },
      { chatId: "oc_trusted_group_123", openId: "ou_user_1" }
    );
    assert.equal(bindRes.ok, true);
    assert.equal(monitor.config.notifications[0].type, "LarkApp");
    assert.equal(monitor.config.notifications[0].receiveId, "oc_trusted_group_123");
    assert.equal(monitor.notifications.length, 1);

    // 4. Test notify via newly bound LarkApp channel
    const testNotifyRes = await assistant.executeTool("control_monitor", { command: "test_notify" });
    assert.equal(testNotifyRes.ok, true);
    assert.equal(mockSdk.created.length, 1);
    assert.equal(mockSdk.created[0].data.receive_id, "oc_trusted_group_123");

    // 5. Pause / resume / undo
    await assistant.executeTool("control_monitor", { command: "pause" });
    assert.equal(monitor.paused, true);
    await assistant.executeTool("control_monitor", { command: "resume" });
    assert.equal(monitor.paused, false);

    // Undo binding restores notifications=[]
    const undoRes = await assistant.executeTool("undo_last_config", {});
    assert.equal(undoRes.ok, true);
    assert.equal(monitor.config.notifications.length, 0);

    monitor.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("FeishuBotServer handles non-blocking ACK, dedup, allowlists, group @mentions, per-chat serialization, quick commands, and hot reconfigure", async () => {
  const { dir, cfgPath } = writeTempConfig({
    watch: [
      {
        from: "深圳",
        to: "株洲",
        date: "20261231",
        trains: [{ code: "V1348", seatCategory: ["硬卧"] }],
      },
    ],
    notifications: [],
    interval: 2,
    delay: 0,
    notifyOnStart: false,
    feishu: {
      enabled: true,
      appId: "cli_app_1",
      appSecret: "secret_1",
      requireMentionInGroup: true,
      allowedUsers: ["ou_allowed"],
      allowedChats: [],
    },
    ai: {
      apiKey: "sk-test",
      model: "qwen3.8-flash",
    },
  });

  const mockSdk = createMockFeishuSdk();
  const executionOrder = [];
  const fakeAssistant = {
    async chat(text, ctx) {
      executionOrder.push(`start:${text}`);
      await new Promise((r) => setTimeout(r, 80));
      executionOrder.push(`end:${text}`);
      return {
        reply: `AI回复:${text}`,
        history: [...(ctx.history || []), { role: "user", content: text }],
        toolCallsExecuted: [],
      };
    },
  };

  try {
    const monitor = new TicketMonitor({
      configPath: cfgPath,
      cr: createFakeCR([]),
    });
    monitor.loadConfig({ notify: false });

    const nowMs = Date.now();
    const bot = new FeishuBotServer(monitor, fakeAssistant, {
      sdk: mockSdk.sdk,
      nowProvider: () => nowMs,
    });
    const started = await bot.start();
    assert.equal(started, true);
    assert.equal(mockSdk.getStats().wsStarts, 1);

    // 1. Unauthorized user blocked
    bot.handleEvent({
      sender: { sender_type: "user", sender_id: { open_id: "ou_stranger" } },
      message: {
        message_id: "om_unauth",
        chat_id: "oc_1",
        chat_type: "p2p",
        message_type: "text",
        create_time: String(nowMs),
        content: JSON.stringify({ text: "改配置" }),
      },
    });
    await bot.flushQueues();
    assert.equal(mockSdk.replies.length, 0);

    // 2. Group message WITHOUT @bot ignored
    bot.handleEvent({
      sender: { sender_type: "user", sender_id: { open_id: "ou_allowed" } },
      message: {
        message_id: "om_group_no_at",
        chat_id: "oc_group_1",
        chat_type: "group",
        message_type: "text",
        create_time: String(nowMs),
        content: JSON.stringify({ text: "随便聊聊" }),
        mentions: [],
      },
    });
    await bot.flushQueues();
    assert.equal(mockSdk.replies.length, 0);

    // 3. Stale message (>5min old) ignored
    bot.handleEvent({
      sender: { sender_type: "user", sender_id: { open_id: "ou_allowed" } },
      message: {
        message_id: "om_stale",
        chat_id: "oc_1",
        chat_type: "p2p",
        message_type: "text",
        create_time: String(nowMs - 10 * 60 * 1000),
        content: JSON.stringify({ text: "旧消息" }),
      },
    });
    await bot.flushQueues();
    assert.equal(mockSdk.replies.length, 0);

    // 4. Non-blocking ACK (<50ms) + duplicate message_id ignored + per-chat strict serialization
    const t0 = Date.now();
    bot.handleEvent({
      sender: { sender_type: "user", sender_id: { open_id: "ou_allowed" } },
      message: {
        message_id: "om_msg_1",
        chat_id: "oc_group_1",
        chat_type: "group",
        message_type: "text",
        create_time: String(nowMs),
        content: JSON.stringify({ text: "@_user_1 第一条指令" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_self" } }],
      },
    });
    // Duplicate push of same message_id
    bot.handleEvent({
      sender: { sender_type: "user", sender_id: { open_id: "ou_allowed" } },
      message: {
        message_id: "om_msg_1",
        chat_id: "oc_group_1",
        chat_type: "group",
        message_type: "text",
        create_time: String(nowMs),
        content: JSON.stringify({ text: "@_user_1 第一条指令" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_self" } }],
      },
    });
    // Second concurrent message in same chat
    bot.handleEvent({
      sender: { sender_type: "user", sender_id: { open_id: "ou_allowed" } },
      message: {
        message_id: "om_msg_2",
        chat_id: "oc_group_1",
        chat_type: "group",
        message_type: "text",
        create_time: String(nowMs),
        content: JSON.stringify({ text: "@_user_1 第二条指令" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_self" } }],
      },
    });
    const ackElapsed = Date.now() - t0;
    assert.ok(ackElapsed < 50, `handleEvent should return immediately (<50ms), took ${ackElapsed}ms`);

    await bot.flushQueues();
    assert.deepEqual(executionOrder, [
      "start:第一条指令",
      "end:第一条指令",
      "start:第二条指令",
      "end:第二条指令",
    ]);
    assert.equal(mockSdk.replies.length, 2);
    assert.equal(JSON.parse(mockSdk.replies[0].data.content).text, "AI回复:第一条指令");
    assert.equal(JSON.parse(mockSdk.replies[1].data.content).text, "AI回复:第二条指令");

    // 5. Quick commands (/whoami, /reset, 撤销) do not call AI
    monitor.saveConfig({ ...monitor.config, interval: 9 }, { notify: false });
    assert.equal(monitor.config.interval, 9);

    bot.handleEvent({
      sender: { sender_type: "user", sender_id: { open_id: "ou_allowed" } },
      message: {
        message_id: "om_whoami",
        chat_id: "oc_p2p_1",
        chat_type: "p2p",
        message_type: "text",
        create_time: String(nowMs),
        content: JSON.stringify({ text: "/whoami" }),
      },
    });
    bot.handleEvent({
      sender: { sender_type: "user", sender_id: { open_id: "ou_allowed" } },
      message: {
        message_id: "om_undo",
        chat_id: "oc_p2p_1",
        chat_type: "p2p",
        message_type: "text",
        create_time: String(nowMs),
        content: JSON.stringify({ text: "撤销" }),
      },
    });
    await bot.flushQueues();
    assert.match(JSON.parse(mockSdk.replies[2].data.content).text, /ou_allowed/);
    assert.match(JSON.parse(mockSdk.replies[3].data.content).text, /已撤销上一次配置修改/);
    assert.equal(monitor.config.interval, 2);

    // 6. Hot reconfigure keeps WS alive when only watch changes, reconnects when appSecret changes
    await bot.reconfigure();
    assert.equal(mockSdk.getStats().wsStarts, 1);
    assert.equal(mockSdk.getStats().wsCloses, 0);

    monitor.config.feishu.appSecret = "secret_2";
    await bot.reconfigure();
    assert.equal(mockSdk.getStats().wsCloses, 1);
    assert.equal(mockSdk.getStats().wsStarts, 2);

    // Helper sanity check
    assert.equal(
      extractTextFromFeishuContent(JSON.stringify({ text: "@_user_1  明天深圳到株洲 " }), [
        { key: "@_user_1" },
      ]),
      "明天深圳到株洲"
    );

    await bot.stop();
    monitor.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
