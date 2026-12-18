import * as lark from "@larksuiteoapi/node-sdk";
import { resolveRuntimeFeishuConfig } from "./monitor.js";
import { log } from "./utils.js";

const MESSAGE_DEDUP_TTL_MS = 10 * 60 * 1000;
const MESSAGE_DEDUP_MAX_SIZE = 1000;
const STALE_MESSAGE_MAX_AGE_MS = 5 * 60 * 1000;
const SESSION_TTL_MS = 30 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

const HELP_TEXT = [
  "🚄 CRTMonitor 飞书 AI 助手使用指南",
  "",
  "你可以直接用自然语言告诉我监控需求，例如：",
  "• 「帮我监控明天深圳到株洲，9点后发车、22点前到的非高铁硬卧」",
  "• 「把 12月31日 上海到北京的 G2 二等座加上监控，每2分钟查一次」",
  "• 「帮我查一下后天深圳到株洲有哪些非高铁硬卧有票」",
  "• 「看看现在在监控哪些车次 / 最近一次查票结果」",
  "• 「把 G2 的监控删掉」或「暂停监控 / 恢复监控 / 立即查一次」",
  "• 「把余票推送发到这里」（自动绑定当前私聊/群为飞书应用推送目标）",
  "",
  "快捷指令（零延迟）：",
  "• 撤销 / /undo ：回滚上一次配置修改",
  "• /reset ：清空当前对话记忆",
  "• /whoami ：查看当前 open_id 与 chat_id（用于白名单配置）",
  "• /help ：查看本帮助",
].join("\n");

function parseCreateTimeMs(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num < 1e12 ? num * 1000 : num;
}

export function extractTextFromFeishuContent(rawContent, mentions = []) {
  let text = "";
  try {
    const parsed = typeof rawContent === "string" ? JSON.parse(rawContent) : rawContent;
    text = String(parsed?.text || "");
  } catch {
    text = String(rawContent || "");
  }

  if (Array.isArray(mentions)) {
    for (const m of mentions) {
      if (m?.key) {
        text = text.split(m.key).join(" ");
      }
    }
  }

  // 兜底清除残留的 @_user_1 类飞书占位符
  text = text.replace(/@_user_\d+/g, " ").replace(/\s+/g, " ").trim();
  return text;
}

export class FeishuBotServer {
  constructor(monitor, assistant, options = {}) {
    this.monitor = monitor;
    this.assistant = assistant;
    this.sdk = options.sdk || lark;
    this.env = options.env || process.env;
    this.nowProvider = options.nowProvider || (() => Date.now());
    this.injectedClient = options.client || null;
    this.injectedWsClient = options.wsClient || null;
    this.botOpenId = options.botOpenId || null;

    this.client = this.injectedClient;
    this.wsClient = this.injectedWsClient;
    this.activeConnectionKey = null;
    this.isRunning = false;

    this.seenMessageIds = new Map();
    this.chatQueues = new Map();
    this.chatSessions = new Map();
    this.cleanupTimer = null;
  }

  getClient() {
    return this.client;
  }

  getRuntimeConfig() {
    return resolveRuntimeFeishuConfig(this.monitor.config, this.env);
  }

  buildConnectionKey(rt) {
    if (!rt.enabled || !rt.appId || !rt.appSecret) return null;
    return `${rt.appId}|${rt.appSecret}|${rt.domain}`;
  }

  cleanupExpiredState() {
    const now = this.nowProvider();
    for (const [msgId, expireAt] of this.seenMessageIds.entries()) {
      if (now >= expireAt) {
        this.seenMessageIds.delete(msgId);
      }
    }
    for (const [chatId, session] of this.chatSessions.entries()) {
      if (now - session.updatedAt >= SESSION_TTL_MS) {
        this.chatSessions.delete(chatId);
      }
    }
  }

  isDuplicateMessage(messageId) {
    const now = this.nowProvider();
    const expireAt = this.seenMessageIds.get(messageId);
    if (expireAt && now < expireAt) {
      return true;
    }
    if (this.seenMessageIds.size >= MESSAGE_DEDUP_MAX_SIZE) {
      const oldestKey = this.seenMessageIds.keys().next().value;
      if (oldestKey) this.seenMessageIds.delete(oldestKey);
    }
    this.seenMessageIds.set(messageId, now + MESSAGE_DEDUP_TTL_MS);
    return false;
  }

  isBotMentioned(message) {
    const mentions = Array.isArray(message?.mentions) ? message.mentions : [];
    if (mentions.length === 0) return false;
    if (this.botOpenId) {
      return mentions.some(
        (m) => m?.id?.open_id === this.botOpenId || m?.id?.user_id === this.botOpenId
      );
    }
    return true;
  }

  async fetchBotOpenId() {
    if (this.botOpenId || !this.client || typeof this.client.request !== "function") {
      return;
    }
    try {
      const res = await this.client.request({
        method: "GET",
        url: "/open-apis/bot/v3/info",
      });
      const openId = res?.bot?.open_id || res?.data?.bot?.open_id;
      if (openId) {
        this.botOpenId = openId;
      }
    } catch {
      // 非致命：获取失败时群聊 @ 检测退化为检查 mentions 列表非空
    }
  }

  /**
   * 飞书长连接事件入口：严格保持同步/瞬时返回（<50ms），避免触发飞书 3 秒超时重推
   */
  handleEvent(data) {
    const sender = data?.sender || {};
    const message = data?.message || {};

    if (sender.sender_type && sender.sender_type !== "user") {
      return;
    }

    const messageId = String(message.message_id || "").trim();
    const chatId = String(message.chat_id || "").trim();
    if (!messageId || !chatId) {
      return;
    }

    const createdMs = parseCreateTimeMs(message.create_time);
    if (createdMs !== null && this.nowProvider() - createdMs > STALE_MESSAGE_MAX_AGE_MS) {
      log.info(`忽略过期飞书消息 (${messageId})`);
      return;
    }

    if (this.isDuplicateMessage(messageId)) {
      return;
    }

    const rtCfg = this.getRuntimeConfig();
    const openId = String(sender?.sender_id?.open_id || "").trim();
    const chatType = String(message.chat_type || "p2p").trim();

    if (rtCfg.allowedUsers.length > 0 && !rtCfg.allowedUsers.includes(openId)) {
      log.warn(
        `拦截未在 allowedUsers 白名单内的飞书用户消息：open_id=${openId || "unknown"} chat_id=${chatId}`
      );
      return;
    }

    if (rtCfg.allowedChats.length > 0 && !rtCfg.allowedChats.includes(chatId)) {
      log.warn(
        `拦截未在 allowedChats 白名单内的飞书会话消息：chat_id=${chatId} open_id=${openId || "unknown"}`
      );
      return;
    }

    if (chatType === "group" && rtCfg.requireMentionInGroup && !this.isBotMentioned(message)) {
      return;
    }

    this.enqueueChat(chatId, () =>
      this.processMessage({
        chatId,
        chatType,
        messageId,
        openId,
        messageType: String(message.message_type || ""),
        rawContent: message.content,
        mentions: message.mentions || [],
      })
    );
  }

  enqueueChat(chatId, taskFn) {
    const prev = this.chatQueues.get(chatId) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(taskFn)
      .catch((err) => {
        log.error(`处理飞书会话 ${chatId} 消息异常：`, err.message || err);
      })
      .finally(() => {
        if (this.chatQueues.get(chatId) === next) {
          this.chatQueues.delete(chatId);
        }
      });
    this.chatQueues.set(chatId, next);
    return next;
  }

  async flushQueues() {
    while (this.chatQueues.size > 0) {
      await Promise.allSettled([...this.chatQueues.values()]);
    }
  }

  async replyMessage(messageId, chatId, text) {
    if (!this.client) {
      throw new Error("飞书 Client 未初始化");
    }
    const content = JSON.stringify({ text: String(text || "") });

    if (messageId && this.client.im?.v1?.message?.reply) {
      try {
        const res = await this.client.im.v1.message.reply({
          path: { message_id: messageId },
          data: {
            msg_type: "text",
            content,
          },
        });
        if (!res || res.code === undefined || res.code === 0) {
          return res;
        }
        log.warn(`飞书 reply 返回非 0 状态 (${res.code}: ${res.msg})，降级使用 create 发送`);
      } catch (err) {
        log.warn("飞书 reply 调用失败，降级使用 create 发送：", err.message || err);
      }
    }

    const res = await this.client.im.v1.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: chatId,
        msg_type: "text",
        content,
      },
    });
    if (res && res.code !== undefined && res.code !== 0) {
      throw new Error(`飞书消息发送失败：${res.msg || `code=${res.code}`}`);
    }
    return res;
  }

  async processMessage({ chatId, chatType, messageId, openId, messageType, rawContent, mentions }) {
    try {
      if (messageType !== "text") {
        await this.replyMessage(
          messageId,
          chatId,
          "目前仅支持文字指令，请发送文字告诉我需要设置的车次、日期与席别。"
        );
        return;
      }

      const text = extractTextFromFeishuContent(rawContent, mentions);
      if (!text) {
        await this.replyMessage(messageId, chatId, HELP_TEXT);
        return;
      }

      const normalizedCmd = text.toLowerCase();

      if (["/help", "help", "帮助", "菜单"].includes(normalizedCmd)) {
        await this.replyMessage(messageId, chatId, HELP_TEXT);
        return;
      }

      if (["/whoami", "whoami", "我的id", "查看id"].includes(normalizedCmd)) {
        const info = [
          "当前飞书身份与会话 ID：",
          `• open_id: ${openId || "（未获取到）"}`,
          `• chat_id: ${chatId}`,
          `• chat_type: ${chatType}`,
          "",
          "可将 open_id / chat_id 填入 config.yml 的 feishu.allowedUsers / allowedChats 启用白名单，或直接对我说「把余票推送发到这里」。",
        ].join("\n");
        await this.replyMessage(messageId, chatId, info);
        return;
      }

      if (["/reset", "reset", "重置会话", "新对话", "清空上下文"].includes(normalizedCmd)) {
        this.chatSessions.delete(chatId);
        await this.replyMessage(messageId, chatId, "已清空当前会话上下文，可以重新开始对话。");
        return;
      }

      if (["/undo", "undo", "撤销", "回滚", "撤销上次修改"].includes(normalizedCmd)) {
        try {
          const res = this.monitor.undoLastConfig({ notify: false });
          await this.replyMessage(
            messageId,
            chatId,
            `✅ 已撤销上一次配置修改并热重载生效：\n\n${res.summary}`
          );
        } catch (err) {
          await this.replyMessage(messageId, chatId, `⚠️ 撤销失败：${err.message || err}`);
        }
        return;
      }

      const now = this.nowProvider();
      const existingSession = this.chatSessions.get(chatId);
      const history =
        existingSession && now - existingSession.updatedAt < SESSION_TTL_MS
          ? existingSession.history
          : [];

      log.info(`收到飞书指令 [${chatType}:${chatId.slice(0, 10)}]: ${text}`);

      const result = await this.assistant.chat(text, {
        chatId,
        chatType,
        openId,
        messageId,
        history,
      });

      this.chatSessions.set(chatId, {
        history: result.history || [],
        updatedAt: this.nowProvider(),
      });

      await this.replyMessage(messageId, chatId, result.reply);
    } catch (err) {
      log.error("飞书 AI 消息处理失败：", err.message || err);
      try {
        await this.replyMessage(
          messageId,
          chatId,
          `⚠️ 处理你的指令时发生错误：${err.message || err}`
        );
      } catch (replyErr) {
        log.error("发送飞书错误回复失败：", replyErr.message || replyErr);
      }
    }
  }

  async start() {
    const rt = this.getRuntimeConfig();
    if (!rt.enabled) {
      log.info("飞书 AI 机器人未启用 (feishu.enabled = false)");
      return false;
    }

    if (!this.injectedWsClient && (!rt.appId || !rt.appSecret)) {
      log.warn(
        "飞书 AI 机器人已启用但缺少 appId / appSecret，请在 config.yml 的 feishu 段或环境变量 FEISHU_APP_ID / FEISHU_APP_SECRET 中配置"
      );
      return false;
    }

    const connKey = this.injectedWsClient ? "__injected__" : this.buildConnectionKey(rt);
    if (this.isRunning && this.activeConnectionKey === connKey) {
      return true;
    }

    if (this.isRunning) {
      await this.stop();
    }

    const domain = rt.domain === "lark" ? this.sdk.Domain.Lark : this.sdk.Domain.Feishu;
    const baseSdkConfig = {
      appId: rt.appId,
      appSecret: rt.appSecret,
      domain,
      loggerLevel: this.sdk.LoggerLevel.warn,
    };

    this.client = this.injectedClient || new this.sdk.Client(baseSdkConfig);
    this.wsClient = this.injectedWsClient || new this.sdk.WSClient(baseSdkConfig);

    await this.fetchBotOpenId();

    const eventDispatcher = new this.sdk.EventDispatcher({}).register({
      "im.message.receive_v1": (data) => {
        this.handleEvent(data);
      },
    });

    await this.wsClient.start({ eventDispatcher });
    this.activeConnectionKey = connKey;
    this.isRunning = true;

    if (!this.cleanupTimer) {
      this.cleanupTimer = setInterval(() => this.cleanupExpiredState(), CLEANUP_INTERVAL_MS);
      this.cleanupTimer.unref?.();
    }

    log.success(
      `飞书长连接 AI 机器人已启动（域名：${rt.domain}，群聊需@：${rt.requireMentionInGroup ? "是" : "否"}）`
    );
    return true;
  }

  async reconfigure() {
    const rt = this.getRuntimeConfig();
    const nextKey = this.injectedWsClient
      ? rt.enabled
        ? "__injected__"
        : null
      : this.buildConnectionKey(rt);

    if (!rt.enabled || !nextKey) {
      if (this.isRunning) {
        log.info("检测到飞书机器人已禁用或缺少凭据，正在关闭长连接...");
        await this.stop();
      }
      return;
    }

    if (this.isRunning && this.activeConnectionKey === nextKey) {
      // 凭据未变化，保持现有长连接不断开
      return;
    }

    log.info("检测到飞书应用配置变化，正在重新建立长连接...");
    await this.stop();
    await this.start();
  }

  async stop() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    if (this.wsClient) {
      try {
        this.wsClient.close?.({ force: true });
      } catch {
        // ignore close errors
      }
      if (!this.injectedWsClient) {
        this.wsClient = null;
      }
    }
    if (!this.injectedClient) {
      this.client = null;
    }
    this.activeConnectionKey = null;
    this.isRunning = false;
  }
}
