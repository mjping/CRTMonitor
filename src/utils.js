import fs from 'node:fs';
import util from 'node:util';
import moment from 'moment';
import chalk from 'chalk';
import { isSea, getAsset } from 'node:sea';

const MAX_LOG_ENTRIES = 200;
const recentLogs = [];

function recordLog(level, args) {
    const entry = {
        time: time(),
        level,
        message: args
            .map((item) =>
                typeof item === 'string'
                    ? item
                    : item instanceof Error
                      ? item.message
                      : util.inspect(item, { depth: 3, breakLength: Infinity })
            )
            .join(' '),
    };
    recentLogs.push(entry);
    if (recentLogs.length > MAX_LOG_ENTRIES) {
        recentLogs.splice(0, recentLogs.length - MAX_LOG_ENTRIES);
    }
}

export function getRecentLogs(limit = 100) {
    const count = Math.max(1, Math.min(Number(limit) || 100, MAX_LOG_ENTRIES));
    return recentLogs.slice(-count);
}

export function clearRecentLogs() {
    recentLogs.length = 0;
}

export function time() {
    return moment().format('YYYY/MM/DD HH:mm:ss');
}

export async function sleep(n) {
    return new Promise((resolve) => {
        setTimeout(() => {
            resolve();
        }, n);
    });
}

export let log = {
    info(...msg) {
        recordLog('info', msg);
        console.log(chalk.cyan(time()), chalk.bold('[Info]'), ...msg);
    },
    error(...msg) {
        recordLog('error', msg);
        console.error(chalk.cyan(time()), chalk.red.bold('[Error]'), ...msg);
    },
    warn(...msg) {
        recordLog('warn', msg);
        console.log(chalk.cyan(time()), chalk.yellow.bold('[Warn]'), ...msg);
    },
    success(...msg) {
        recordLog('success', msg);
        console.log(chalk.cyan(time()), chalk.green.bold('[Success]'), ...msg);
    },
    direct(...msg) {
        recordLog('info', msg);
        console.log(chalk.magenta(...msg));
    },
    title(...msg) {
        console.log(chalk.cyan.bold(...msg));
    },
    line() {
        console.log();
    },
};

export function asset(name) {
    if (isSea()) {
        return getAsset(name, 'UTF-8');
    } else {
        return fs.readFileSync(name);
    }
}
