import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {setShutdownReason,getShutdownReason,formatShutdownSnapshot} from '../gateway/src/shutdown-state.mjs';

export const GATEWAY_LOG = 'gateway.log';
export const ERROR_LOG = 'error.log';
const GATEWAY_MAX = 5 * 1024 * 1024;
const ERROR_MAX = 2 * 1024 * 1024;

let activeDir = '';
let breadcrumb = 'startup';
let meta = {
  platform: process.platform,
  arch: process.arch,
  version: '1.0.0',
  electron: process.versions?.electron || '',
  packaged: false,
};
let hooksInstalled = false;
let headerWritten = false;

export function userDataDir() {
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'qjin-canvas-connector');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'qjin-canvas-connector');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'qjin-canvas-connector');
}

export function logDirectory() {
  return activeDir || userDataDir();
}

export function setBreadcrumb(name) {
  breadcrumb = String(name || 'startup');
}

export function maskSecret(value) {
  const s = String(value ?? '');
  if (!s) return '';
  if (s.includes('••••')) return s;
  if (/^bg-[0-9a-fA-F]{16,}$/.test(s)) return 'bg-' + s.slice(3, 9) + '••••' + s.slice(-4);
  if (s.length > 12) return s.slice(0, 8) + '••••' + s.slice(-4);
  return '••••';
}

export function redact(input) {
  let s = String(input ?? '');
  s = s.replace(/("(?:apiKey|token|authorization|license)"\s*:\s*")([^"]*)(")/gi, (_, a, v, c) => a + maskSecret(v) + c);
  s = s.replace(/\b(Bearer)\s+(\S+)/gi, (_, p, t) => p + ' ' + maskSecret(t));
  s = s.replace(/\bbg-[0-9a-fA-F]{16,}\b/g, m => maskSecret(m));
  s = s.replace(/\bBG-DEMO-2026\b/g, 'BG-DEMO••••2026');
  s = s.replace(/\b[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{20,}\b/g, m => maskSecret(m));
  s = s.replace(/("(?:apiKey|token|authorization|license|password|cookie|cookies|sessionid|sessionid_ss|encrypted_key|app_bound_encrypted_key)"\s*:\s*")([^"]*)(")/gi, (_, a, v, c) => a + maskSecret(v) + c);
  s = s.replace(/("value"\s*:\s*")([^"]{13,})(")/g, (_, a, v, c) => a + maskSecret(v) + c);
  s = s.replace(/base64\.b64decode\(\s*(['"])[\s\S]*?\1\s*\)/g, 'base64.b64decode("[redacted]")');
  s = s.replace(/[A-Za-z0-9+/]{80,}={0,2}/g, '[redacted-base64]');
  s = s.replace(/((?:password|passwd|safe storage password)\s*[:=]\s*)(\S+)/gi, (_, a, v) => a + maskSecret(v));
  s = s.replace(/\/bin\/(?:bash|sh|zsh)\b[^\n]*/g, '/bin/bash …（命令行已省略）');
  s = s.replace(/\bexport\s+[A-Za-z_][A-Za-z0-9_]*=\S+/g, '[redacted-env]');
  s = s.replace(/\b(?:CLI_|CUA_)[A-Z0-9_]*=\S+/g, '[redacted-env]');
  return s;
}

function formatEntry(level, message, err) {
  const ts = new Date().toISOString();
  const msg = redact(message);
  const lines = [`[${ts}] [${level}] [${breadcrumb}] ${msg}`];
  if (err?.stack) {
    const stack = redact(String(err.stack));
    if (stack && stack !== msg) lines.push(stack);
  }
  return lines.join('\n') + '\n';
}


const LOG_ENTRY_RE = /^\[\d{4}-\d{2}-\d{2}T[^\]]+\] \[(?:error|warn|info)\] /m;

export function completeLogText(raw) {
  const text = String(raw ?? '');
  if (!text.trim()) return '';
  const match = text.match(LOG_ENTRY_RE);
  if (!match) return '';
  const start = text.indexOf(match[0]);
  return text.slice(start).replace(/\s+$/, '');
}

function trimToCompleteEntry(buf) {
  const text = buf.toString('utf8');
  const match = text.match(LOG_ENTRY_RE);
  if (!match) return buf;
  const start = text.indexOf(match[0]);
  if (start <= 0) return buf;
  return Buffer.from(text.slice(start));
}

export function rotateLogFile(file, maxBytes) {
  try {
    if (!fs.existsSync(file)) return false;
    const size = fs.statSync(file).size;
    if (size <= maxBytes) return false;
    let body;
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      fs.readSync(fd, buf, 0, maxBytes, size - maxBytes);
      const nl = buf.indexOf(10);
      body = nl >= 0 && nl + 1 < buf.length ? buf.subarray(nl + 1) : buf;
      body = trimToCompleteEntry(Buffer.from(body));
    } finally {
      fs.closeSync(fd);
    }
    // Windows 不允许重命名覆盖仍被打开的文件（EPERM），因此先读完并关闭句柄再替换。
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

function resolveDir() {
  const candidates = [activeDir, userDataDir(), path.join(os.tmpdir(), 'qjin-canvas-connector-logs')].filter(Boolean);
  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, '.log-ok');
      fs.writeFileSync(probe, '');
      try { fs.unlinkSync(probe); } catch {}
      activeDir = dir;
      return dir;
    } catch {}
  }
  return candidates[0] || userDataDir();
}

function append(fileName, text, maxBytes) {
  try {
    const dir = resolveDir();
    const file = path.join(dir, fileName);
    rotateLogFile(file, maxBytes);
    fs.appendFileSync(file, text);
  } catch {
    try {
      const fallback = path.join(os.tmpdir(), 'qjin-canvas-connector-logs');
      fs.mkdirSync(fallback, { recursive: true });
      activeDir = fallback;
      fs.appendFileSync(path.join(fallback, fileName), text);
    } catch {}
  }
}

function write(level, message, err) {
  const text = formatEntry(level, message, err);
  try { console.log(text.trimEnd()); } catch {}
  append(GATEWAY_LOG, text, GATEWAY_MAX);
  if (level === 'error' || level === 'warn') append(ERROR_LOG, text, ERROR_MAX);
}

function joinArgs(args) {
  return args.map(a => {
    if (a instanceof Error) return a.message || String(a);
    if (typeof a === 'string') return a;
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(' ');
}

export function log(...args) {
  const err = args.find(a => a instanceof Error);
  const msg = joinArgs(args);
  const isErr = !!err || /失败|错误|✗|报错|断开|未找到|无法|崩溃|crash|failed|\berror\b/i.test(msg);
  const isWarn = /⚠️|警告|\bwarn/i.test(msg);
  write(isErr ? 'error' : isWarn ? 'warn' : 'info', msg, err);
}

log.warn = (...args) => {
  const err = args.find(a => a instanceof Error);
  write('warn', joinArgs(args), err);
};

log.error = (...args) => {
  const err = args.find(a => a instanceof Error);
  write('error', joinArgs(args), err);
};

export function logError(message, err) {
  const e = err instanceof Error ? err : message instanceof Error ? message : (err != null ? new Error(String(err)) : undefined);
  const msg = message instanceof Error ? (message.message || String(message)) : String(message);
  write('error', msg, e);
}

export function writeTestError() {
  const prev = breadcrumb;
  setBreadcrumb('diagnostics');
  const err = new Error('连接器诊断：这是一条测试错误，用于确认日志与界面可用');
  logError(err.message, err);
  setBreadcrumb(prev);
}

export function initLogger(opts = {}) {
  if (opts.version) meta.version = String(opts.version);
  if (typeof opts.packaged === 'boolean') meta.packaged = opts.packaged;
  if (opts.dir) {
    activeDir = opts.dir;
    headerWritten = false;
  }
  resolveDir();
  if (!hooksInstalled) {
    hooksInstalled = true;
    process.on('uncaughtException', (err) => {
      const prev = breadcrumb;
      setBreadcrumb('uncaughtException');
      setShutdownReason('uncaught-exception', { message: err?.message || String(err) });
      logError('未捕获异常 ' + (err?.message || err), err);
      log.warn(formatShutdownSnapshot('未捕获异常时的等待状态'));
      setBreadcrumb(prev);
    });
    process.on('unhandledRejection', (reason) => {
      const prev = breadcrumb;
      setBreadcrumb('unhandledRejection');
      const err = reason instanceof Error ? reason : new Error(String(reason));
      setShutdownReason('unhandled-rejection', { message: err.message || String(reason) });
      logError('未处理的 Promise 拒绝 ' + (err.message || reason), err);
      log.warn(formatShutdownSnapshot('未处理拒绝时的等待状态'));
      setBreadcrumb(prev);
    });
  }
  if (!headerWritten) {
    headerWritten = true;
    setBreadcrumb('startup');
    write('info', `Q金画布连接器启动 platform=${meta.platform} arch=${meta.arch} version=${meta.version} electron=${meta.electron || 'none'} packaged=${meta.packaged}`);
  }
}

export function installAppHooks(electronApp) {
  if (!electronApp?.on) return;
  try {
    if (typeof electronApp.isPackaged === 'boolean') meta.packaged = electronApp.isPackaged;
    if (typeof electronApp.getVersion === 'function') meta.version = electronApp.getVersion();
  } catch {}
  electronApp.on('render-process-gone', (_event, wc, details) => {
    const prev = breadcrumb;
    setBreadcrumb('crash');
    logError(`渲染进程退出 reason=${details?.reason || ''} exit=${details?.exitCode ?? ''} url=${wc?.getURL?.() || ''}`);
    setBreadcrumb(prev);
  });
  electronApp.on('child-process-gone', (_event, details) => {
    const prev = breadcrumb;
    setBreadcrumb('crash');
    logError(`子进程退出 type=${details?.type || ''} name=${details?.name || ''} reason=${details?.reason || ''} exit=${details?.exitCode ?? ''}`);
    setBreadcrumb(prev);
  });
  electronApp.on('before-quit', () => {
    if (!getShutdownReason().code) setShutdownReason('user-quit');
    const prev = breadcrumb;
    setBreadcrumb('shutdown');
    log.warn(formatShutdownSnapshot('应用即将退出'));
    setBreadcrumb(prev);
  });
  electronApp.on('will-quit', () => {
    if (!getShutdownReason().code) setShutdownReason('user-quit');
    const prev = breadcrumb;
    setBreadcrumb('shutdown');
    log.warn(formatShutdownSnapshot('应用正在退出'));
    setBreadcrumb(prev);
  });
  electronApp.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !getShutdownReason().code) setShutdownReason('window-closed');
    const prev = breadcrumb;
    setBreadcrumb('shutdown');
    log.warn(formatShutdownSnapshot('所有窗口已关闭'));
    setBreadcrumb(prev);
  });
  if (typeof electronApp.quit === 'function') hookExitSignals();
}

let exitSignalsHooked = false;
function hookExitSignals() {
  if (exitSignalsHooked) return;
  exitSignalsHooked = true;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    try {
      process.on(signal, function onSignal() {
        process.removeListener(signal, onSignal);
        setShutdownReason('signal-exit', { signal });
        const prev = breadcrumb;
        setBreadcrumb('shutdown');
        log.warn(formatShutdownSnapshot('信号退出 ' + signal));
        setBreadcrumb(prev);
        try { process.kill(process.pid, signal); } catch { process.exit(1); }
      });
    } catch {}
  }
  process.on('exit', (code) => {
    try { log.warn(formatShutdownSnapshot(`进程退出 code=${code}`)); } catch {}
  });
}

export function attachWebContents(wc, name = 'window') {
  if (!wc?.on) return;
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame && code === -3) return;
    const prev = breadcrumb;
    setBreadcrumb('startup');
    logError(`页面加载失败 window=${name} code=${code} ${desc} url=${url} main=${!!isMainFrame}`);
    setBreadcrumb(prev);
  });
  wc.on('console-message', (...args) => {
    let level, message, line, sourceId;
    if (args[1] && typeof args[1] === 'object' && ('level' in args[1] || 'message' in args[1])) {
      level = args[1].level;
      message = args[1].message;
      line = args[1].lineNumber ?? args[1].line;
      sourceId = args[1].sourceId;
    } else {
      [, level, message, line, sourceId] = args;
    }
    const n = typeof level === 'string' ? level : Number(level);
    if (n === 2 || n === 3 || n === 'error') {
      const prev = breadcrumb;
      setBreadcrumb('renderer');
      logError(`渲染进程控制台 window=${name} ${message} ${sourceId || ''}:${line || ''}`);
      setBreadcrumb(prev);
    }
  });
  wc.on('crash', () => {
    const prev = breadcrumb;
    setBreadcrumb('crash');
    logError(`webContents 崩溃 window=${name}`);
    setBreadcrumb(prev);
  });
}

const ENTRY_START = /^\[(\d{4}-\d{2}-\d{2}T[^\]]+)\] \[(error|warn|info|debug)\] /;

export function parseLogEntries(text) {
  const entries = [];
  let current = null;
  const push = () => {
    if (current) {
      current.text = current.lines.join('\n');
      entries.push(current);
    }
    current = null;
  };
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = line.match(ENTRY_START);
    if (m) {
      push();
      current = { ts: m[1], timeMs: Date.parse(m[1]), level: m[2], lines: [line] };
      continue;
    }
    if (current) current.lines.push(line);
  }
  push();
  return entries.filter(e => e.text.replace(/\s+$/, '') !== '');
}

export function callLogTokens(call = {}) {
  const tokens = [];
  const id = String(call.id ?? call.callId ?? '').trim();
  if (id) tokens.push(id);
  const prefixed = id.match(/^canvas_(.+)$/i);
  if (prefixed?.[1]) tokens.push(prefixed[1]);
  return [...new Set(tokens)].filter(t => t.length >= 8);
}

export function parseDurationMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, value);
  const s = String(value ?? '').trim();
  const m = s.match(/^(\d+(?:\.\d+)?)\s*s$/i);
  if (m) return Math.round(Number(m[1]) * 1000);
  return 0;
}

export function isCallLogQuery(options) {
  if (!options || typeof options !== 'object') return false;
  const id = String(options.callId ?? options.id ?? '').trim();
  return Boolean(id || (options.startedAt != null && options.startedAt !== ''));
}

export function filterLogEntries(entries, options = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const tokens = (options.tokens || callLogTokens(options)).filter(Boolean);
  if (tokens.length) {
    // Token matches already include attached unnumbered lines (stack traces, diagnostics).
    // Do not pull in other numbered entries in the same time span: concurrent calls overlap.
    return list.filter(e => tokens.some(t => e.text.includes(t)));
  }
  const startedAt = Number(options.startedAt);
  if (!Number.isFinite(startedAt)) return [];
  const durationMs = parseDurationMs(options.duration ?? options.durationMs);
  const running = options.status === '处理中';
  const start = startedAt - 2000;
  const end = running ? (Number(options.now) || Date.now()) : startedAt + durationMs + 10000;
  return list.filter(e => Number.isFinite(e.timeMs) && e.timeMs >= start && e.timeMs <= end);
}

function formatLogEntries(entries) {
  if (!entries.length) return '';
  return entries.map(e => e.text).join('\n').replace(/\s+$/, '');
}

export function findLogErrorFocus(text) {
  const s = String(text ?? '');
  const errorLine = s.search(/(?:^|\n)Error:/);
  if (errorLine >= 0) return s[errorLine] === 'E' ? 0 : errorLine + 1;
  const official = s.indexOf('豆包官方生成失败');
  if (official >= 0) return official;
  const officialId = s.indexOf('官方单号：');
  if (officialId >= 0) {
    const line = s.lastIndexOf('\n', officialId);
    return line < 0 ? officialId : line + 1;
  }
  const hdr = s.search(/(?:^|\n)\[[^\n\]]*\] \[error\] /);
  if (hdr >= 0) return s[hdr] === '[' ? 0 : hdr + 1;
  return -1;
}

export function readDiagnosticLogs(options = {}) {
  const dir = logDirectory();
  const errorPath = path.join(dir, ERROR_LOG);
  const gatewayPath = path.join(dir, GATEWAY_LOG);
  const read = (p) => {
    try { return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''; } catch (e) { return '（读取失败：' + (e.message || e) + '）'; }
  };
  const errorRaw = read(errorPath);
  const errorText = errorRaw.startsWith('（读取失败：') ? errorRaw : completeLogText(errorRaw);
  if (isCallLogQuery(options)) {
    const tokens = callLogTokens(options);
    const readFailed = errorRaw.startsWith('（读取失败：');
    const errorEntries = readFailed ? [] : filterLogEntries(parseLogEntries(errorText), { ...options, tokens });
    const foundId = tokens.length && errorEntries.some(e => tokens.some(t => e.text.includes(t)));
    const found = readFailed ? false : (tokens.length ? foundId : errorEntries.length > 0);
    const note = readFailed
      ? errorRaw
      : foundId
        ? '本段只含这一条调用的错误记录。'
        : tokens.length
          ? '没有找到这条调用的错误记录。'
          : (errorEntries.length
            ? '未在日志中找到该调用编号，已按起止时间筛选。'
            : '没有找到这条调用的错误记录。');
    const label = [options.time, options.model, options.from, options.status, options.duration].map(v => String(v || '').trim()).filter(Boolean).join(' · ');
    const callId = String(options.id || options.callId || '').trim();
    const body = readFailed ? errorRaw : (formatLogEntries(errorEntries) || '（没有这条调用的错误记录）');
    const parts = [
      `日志目录：${dir}`,
      note,
    ];
    if (label) parts.push(`调用：${label}`);
    if (callId) parts.push(`编号：${callId}`);
    parts.push('', body, '');
    const text = redact(parts.join('\n'));
    return { dir, errorLog: errorPath, gatewayLog: gatewayPath, text, scoped: true, found, note, focusIndex: findLogErrorFocus(text) };
  }
  const text = redact([
    `日志目录：${dir}`,
    `error.log：${errorPath}`,
    '',
    errorText || '（还没有错误记录）',
    '',
  ].join('\n'));
  return { dir, errorLog: errorPath, gatewayLog: gatewayPath, text, scoped: false, focusIndex: findLogErrorFocus(text) };
}

export function diagnosticFileName(now = new Date(), options = {}) {
  const pad = n => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return isCallLogQuery(options) ? `Q金画布连接器-这条调用错误日志-${stamp}.txt` : `Q金画布连接器-错误日志-${stamp}.txt`;
}

export function exportDiagnosticLogs(destPath, options = {}) {
  const dest = path.resolve(String(destPath || ''));
  if (!destPath || dest.endsWith(path.sep)) throw new Error('请选择要保存的日志文件路径');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const { text } = readDiagnosticLogs(options);
  fs.writeFileSync(dest, text, 'utf8');
  return { path: dest, bytes: Buffer.byteLength(text, 'utf8') };
}
