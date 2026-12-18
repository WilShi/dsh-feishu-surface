/**
 * Console log exporter for the cordis Logger service.
 *
 * dsh surfaces do not mount a console exporter by default: `ctx.logger.*`
 * records land in the in-memory buffer and are never printed. A bridge
 * plugin needs operator-visible logs, so this module turns structured logger
 * messages into stderr diagnostics without changing application stdout.
 *
 * @module @dsh-feishu/dsh-feishu/console-exporter
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
/** Default size and retention for the Feishu-only diagnostic log. */
export const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_LOG_MAX_FILES = 3;
/** Best-effort JSON for a non-string log arg (never throws; Error → message). */
function safeStringify(value) {
    if (value instanceof Error)
        return value.stack ?? value.message;
    try {
        const json = JSON.stringify(value);
        return json === undefined ? String(value) : json;
    }
    catch {
        return String(value);
    }
}
/**
 * Format one structured message as a console line prefix.
 * @param message - the structured log record (fields used for the prefix).
 * @returns an ISO-timestamped `[time] name [type]` prefix.
 */
export function formatMessage(message) {
    const time = new Date(message.ts).toISOString();
    return `[${time}] ${message.name} [${message.type}]`;
}
/**
 * Build a console exporter: every Feishu diagnostic goes to stderr,
 * `debug` printed ONLY when `FEISHU_DEBUG` is set (the test bot runs with
 * it; production stays quiet).
 *
 * When `logFile` is given, every exported record is ALSO appended to that
 * file (so the dsh-feishu log survives the terminal and can be shipped by the
 * `/log` command / error-card "Export log" button). `debug` stays gated by
 * `FEISHU_DEBUG` in both sinks to keep the file bounded.
 * @param logFile - optional absolute path to append the dsh-feishu log to.
 * @param options - Feishu logger name and bounded diagnostic-file retention.
 * @returns a cordis logger exporter.
 */
export function consoleExporter(logFile, options = {}) {
    const debugEnabled = process.env.FEISHU_DEBUG === '1';
    const loggerName = options.loggerName ?? 'feishu';
    const maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
    const maxFiles = options.maxFiles ?? DEFAULT_LOG_MAX_FILES;
    const ownsRecord = (message) => message.name === loggerName ||
        message.name.startsWith(`${loggerName}.`) ||
        message.name.startsWith(`${loggerName}:`) ||
        message.name.startsWith(`${loggerName}/`);
    const rotateIfNeeded = (incomingBytes) => {
        if (logFile === undefined || !existsSync(logFile))
            return;
        if (statSync(logFile).size + incomingBytes <= maxBytes)
            return;
        for (let index = maxFiles; index >= 1; index -= 1) {
            const target = `${logFile}.${index}`;
            if (index === maxFiles && existsSync(target))
                rmSync(target, { force: true });
            const source = index === 1 ? logFile : `${logFile}.${index - 1}`;
            if (existsSync(source))
                renameSync(source, target);
        }
    };
    return {
        // cordis filters by exporter.levels before export(): debug is level 3,
        // the logger default is 1, so without this debug never reaches us.
        levels: { default: 3 },
        export(message) {
            if (!ownsRecord(message))
                return;
            if (message.type === 'debug' && !debugEnabled)
                return;
            const line = formatMessage(message);
            if (logFile !== undefined) {
                try {
                    // Best-effort: a failed file write must never break a log record.
                    mkdirSync(dirname(logFile), { recursive: true });
                    const record = `${line} ${message.args.map((arg) => (typeof arg === 'string' ? arg : safeStringify(arg))).join(' ')}\n`;
                    rotateIfNeeded(Buffer.byteLength(record));
                    appendFileSync(logFile, record);
                }
                catch {
                    // swallow
                }
            }
            console.error(line, ...message.args);
        },
    };
}
