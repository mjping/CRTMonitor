import fs from "node:fs";
import { TicketMonitor } from "./monitor.js";
import { AIAssistant } from "./ai-agent.js";
import { FeishuBotServer } from "./feishu-bot.js";
import { time, log } from "./utils.js";

let feishuBot = null;
const monitor = new TicketMonitor({
  configPath: "config.yml",
  sharedLarkClientProvider: () => feishuBot?.getClient() || null,
});
const assistant = new AIAssistant(monitor);
feishuBot = new FeishuBotServer(monitor, assistant);
monitor.onConfigReloaded = () => {
  feishuBot.reconfigure().catch((err) => {
    log.error("热重载飞书机器人配置失败：", err.message || err);
  });
};

let isShuttingDown = false;

async function shutdown(reason, isError = false) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  if (isError && reason) {
    log.error("发生未捕获异常：", reason);
    log.line();
    try {
      await monitor.sendMsg({
        time: time(),
        content: `车票监控程序异常退出：${reason.message || reason}`,
      });
    } catch {
      // ignore notification errors during shutdown
    }
  } else {
    log.info(`收到退出信号 (${reason || "EXIT"})，正在优雅关闭...`);
  }

  monitor.stop();
  if (feishuBot) {
    try {
      await feishuBot.stop();
    } catch {
      // ignore close errors
    }
  }
  process.exit(isError ? 1 : 0);
}

process.title = "CR Ticket Monitor";
process.on("uncaughtException", (err) => shutdown(err, true));
process.on("unhandledRejection", (err) => shutdown(err, true));
process.on("SIGINT", () => shutdown("SIGINT", false));
process.on("SIGTERM", () => shutdown("SIGTERM", false));

async function startFeishuBotIfEnabled() {
  try {
    await feishuBot.start();
  } catch (err) {
    log.error("启动飞书长连接 AI 机器人失败（余票监控将继续运行）：", err.message || err);
  }
}

async function startMonitoringMode() {
  try {
    monitor.loadConfig({ notify: true, isReload: false });
  } catch (err) {
    log.error(err.message || err);
    process.exit(1);
  }
  monitor.watchConfigFile();
  await startFeishuBotIfEnabled();
  monitor.startMonitoring({ initialDelayMs: 5000 });
}

async function main() {
  if (process.stdout.isTTY) {
    console.clear();
  }
  log.title(String.raw`
           __________  ________  ___
          / ____/ __ \/_  __/  |/  /
         / /   / /_/ / / / / /|_/ /
        / /___/ _  _/ / / / /  / /
        \____/_/ |_| /_/ /_/  /_/

`);
  log.line();

  const args = process.argv.slice(2);

  if (args.includes("--monitor") || args.includes("-m")) {
    log.info("直接启动监控模式");
    await startMonitoringMode();
    return;
  }

  try {
    fs.accessSync("config.yml");

    log.info("检测到配置文件 config.yml");
    log.info("请选择运行模式：");
    log.info("1. 直接启动监控 (输入 1)");
    log.info("2. 进入交互配置模式 (输入 2)");
    log.info("或者等待 5 秒自动启动监控模式");
    log.line();

    const { createInterface } = await import("node:readline");
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    let userChoice = false;
    const timeout = setTimeout(() => {
      if (!userChoice) {
        rl.close();
        log.info("自动选择监控模式");
        startMonitoringMode();
      }
    }, 5000);

    rl.on("line", (input) => {
      userChoice = true;
      clearTimeout(timeout);
      rl.close();

      const choice = input.trim();
      if (choice === "1" || choice === "") {
        log.info("启动监控模式...");
        startMonitoringMode();
      } else if (choice === "2") {
        log.info("进入交互配置模式...");
        import("./cli.js");
      } else {
        log.info("无效输入，启动监控模式...");
        startMonitoringMode();
      }
    });
  } catch {
    log.warn("未找到配置文件 config.yml");
    log.info("启动交互配置模式...");
    log.line();
    import("./cli.js");
  }
}

main();
