// Run canvas /tool/exec inside a short-lived Chromium page that has loaded
// Doubao's own scripts. The Node session client can create the canvas and
// poll it, but since Doubao Work 2.38.25, unsigned Node POSTs to /tool/exec
// come back HTTP 200, content-type text/plain, content-length 0. The same
// cookies, sent from a doubao.com page, reach the business layer.
//
// This does not attach to the user's running Doubao Work process, does not
// reuse the user's Chrome profile, and does not invent anti-bot signatures.
//
// On Apple Silicon, an Intel/x64 豆园 worker runs under Rosetta. A direct
// spawn of the universal Google Chrome binary then also runs as x64, which
// Chrome itself warns is untested and can leave the debug port unready.

import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { previewBody } from './http-diag.mjs';

const DESKTOP_PARAMS = {
  aid: '1044603',
  real_aid: '1044603',
  device_platform: 'web',
  doubao_device_platform: 'desktop',
  version_code: '20800',
  language: 'zh',
  samantha_web: '1',
  'use-olympus-account': '1',
  channel: 'mac_official',
  client_platform: 'pc_client',
  pkg_type: 'release_version',
  runtime: 'web',
  web_platform: 'desktop',
};

export const DEBUG_PORT_TIMEOUT_MS = 20_000;
export const DEBUG_PORT_ATTEMPTS = 2;
const ARCH_BIN = '/usr/bin/arch';
const CHROME_OUTPUT_LIMIT = 4000;

export function isEmptyCanvasResponse(status, text) {
  return Number(status) === 200 && !String(text ?? '').trim();
}

export function chromiumCandidates(platform = process.platform, env = process.env) {
  const extra = [env.BEAN_CHROME_PATH, env.CHROME_PATH].filter(Boolean);
  if (platform === 'darwin') {
    return [...extra,
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  }
  if (platform === 'win32') {
    const pf = env.PROGRAMFILES || 'C:\\Program Files';
    const pf86 = env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const local = env.LOCALAPPDATA || '';
    return [...extra,
      join(pf, 'Google/Chrome/Application/chrome.exe'),
      join(pf86, 'Google/Chrome/Application/chrome.exe'),
      local && join(local, 'Google/Chrome/Application/chrome.exe'),
      join(pf, 'Microsoft/Edge/Application/msedge.exe'),
    ].filter(Boolean);
  }
  return [...extra, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'];
}

export function findChromium(platform = process.platform, env = process.env, exists = existsSync) {
  return chromiumCandidates(platform, env).find(path => exists(path)) || '';
}

export function toCdpCookies(jarCookies) {
  return (jarCookies || []).map((cookie) => {
    const item = {
      name: cookie.key,
      value: cookie.value,
      path: cookie.path || '/',
      secure: !!cookie.secure,
      httpOnly: !!cookie.httpOnly,
      url: 'https://www.doubao.com/',
    };
    const domain = String(cookie.domain || 'doubao.com').replace(/^\./, '');
    item.domain = cookie.hostOnly ? domain : '.' + domain;
    if (cookie.expires instanceof Date && Number.isFinite(cookie.expires.getTime()) && cookie.expires.getTime() > Date.now()) {
      item.expires = Math.floor(cookie.expires.getTime() / 1000);
    }
    return item;
  });
}

export function desktopQuery(session) {
  const params = new URLSearchParams(DESKTOP_PARAMS);
  if (session?.clientVersion) {
    params.set('pc_version', session.clientVersion);
    params.set('doubao_pc_version', session.clientVersion);
  }
  const client = session?.clientInfo || {};
  if (client.webId) params.set('web_id', client.webId);
  if (client.deviceId) {
    params.set('device_id', client.deviceId);
    params.set('fp', 'verify_' + client.deviceId);
  }
  if (client.teaUuid) params.set('tea_uuid', client.teaUuid);
  if (client.chromiumVersion) params.set('chromium_version', client.chromiumVersion);
  params.set('tz_name', Intl.DateTimeFormat().resolvedOptions().timeZone);
  if (session?.country) {
    params.set('region', session.country);
    params.set('sys_region', session.country);
  }
  return params.toString();
}

export function shouldSpawnChromeAsArm64({
  platform = process.platform,
  arch = process.arch,
  execFileSyncImpl = execFileSync,
  existsSyncImpl = existsSync,
  archBin = ARCH_BIN,
} = {}) {
  if (platform !== 'darwin' || arch === 'arm64') return false;
  if (!existsSyncImpl(archBin)) return false;
  try {
    return String(execFileSyncImpl('/usr/sbin/sysctl', ['-n', 'hw.optional.arm64'], { encoding: 'utf8', timeout: 1000 })).trim() === '1';
  } catch {
    return false;
  }
}

export function chromeLaunchArgs({ port, profile, platform = process.platform }) {
  const args = [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-extensions',
  ];
  if (platform === 'darwin') {
    args.push('--use-mock-keychain', '--password-store=basic');
  }
  args.push('about:blank');
  return args;
}

export function chromeSpawnInvocation(binary, args, { forceArm64 = false, archBin = ARCH_BIN } = {}) {
  if (forceArm64) return { command: archBin, args: ['-arm64', binary, ...args] };
  return { command: binary, args };
}

export function formatFetchCause(error) {
  if (!error) return 'unknown error';
  const parts = [error.message || String(error)];
  const cause = error.cause;
  if (cause && typeof cause === 'object') {
    if (cause.code) parts.push('cause.code=' + cause.code);
    if (cause.message && cause.message !== error.message) parts.push('cause=' + cause.message);
    if (cause.syscall) parts.push('syscall=' + cause.syscall);
    if (cause.address) parts.push('address=' + cause.address);
    if (cause.port != null && cause.port !== '') parts.push('refusedPort=' + cause.port);
  } else if (error.code && String(error.code) !== String(error.message)) {
    parts.push('code=' + error.code);
  }
  return parts.join(' ');
}

export function formatDebugPortError({
  port,
  lastError,
  exitCode = null,
  signal = null,
  spawnError,
  chromeOutput = '',
  polls,
  attempt,
  via,
} = {}) {
  const bits = [];
  if (port != null && port !== '') bits.push('port=' + port);
  if (via) bits.push('via=' + via);
  if (attempt) bits.push('attempt=' + attempt);
  if (spawnError) bits.push('spawn=' + formatFetchCause(spawnError));
  if (exitCode != null || signal) bits.push('exit=' + (exitCode ?? 'none') + '/' + (signal ?? 'none'));
  if (lastError) bits.push(lastError);
  if (polls != null) bits.push('polls=' + polls);
  const chrome = previewBody(chromeOutput || '');
  if (chrome) bits.push('chrome: ' + chrome);
  return '浏览器调试口未就绪：' + bits.join('；');
}

export function createProcessOutput(limit = CHROME_OUTPUT_LIMIT) {
  let text = '';
  const append = (chunk) => {
    text += String(chunk ?? '');
    if (text.length > limit) text = text.slice(-limit);
  };
  return {
    append,
    text: () => text,
    attach(child) {
      const stdout = child?.stdout;
      const stderr = child?.stderr;
      if (!stdout && !stderr) return;
      stdout?.setEncoding?.('utf8');
      stderr?.setEncoding?.('utf8');
      stdout?.on?.('data', append);
      stderr?.on?.('data', append);
    },
  };
}

function portFromUrl(url) {
  try { return new URL(url).port || ''; }
  catch { return ''; }
}

export async function waitDebugPort(url, timeoutMs, {
  fetchImpl = fetch,
  now = () => Date.now(),
  sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
  child,
  output,
  port = portFromUrl(url),
  attempt,
  via,
  pollMs = 200,
} = {}) {
  const until = now() + timeoutMs;
  let last = 'no response';
  let polls = 0;
  const fail = (extra = {}) => new Error(formatDebugPortError({
    port, lastError: last, exitCode: child?.exitCode ?? null, signal: child?.signalCode ?? null,
    spawnError: child?.spawnError, chromeOutput: output?.text?.() || '', polls, attempt, via, ...extra,
  }));
  while (now() < until) {
    polls++;
    if (child?.spawnError) throw fail();
    if (child && child.exitCode !== null) throw fail();
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(800) });
      if (response.ok) return response.json();
      last = 'HTTP ' + response.status;
    } catch (error) {
      last = formatFetchCause(error);
    }
    await sleep(pollMs);
  }
  throw fail();
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function scheduleProfileCleanup(profiles) {
  for (const dir of profiles) {
    setTimeout(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} }, 3000).unref?.();
  }
}

export async function openCanvasDebugBrowser({
  chromePath,
  profileDir,
  signal,
  spawnImpl = spawn,
  fetchImpl = fetch,
  sleep,
  now,
  freePortImpl = freePort,
  timeoutMs = DEBUG_PORT_TIMEOUT_MS,
  maxAttempts = DEBUG_PORT_ATTEMPTS,
  forceArm64,
  log = (...args) => console.error(...args),
} = {}) {
  const binary = chromePath || findChromium();
  if (!binary) {
    throw new Error('本机没有可用的 Chrome / Edge，无法在页面上下文提交 /tool/exec。请安装 Google Chrome 后再试。');
  }
  let useArm64 = forceArm64 ?? shouldSpawnChromeAsArm64();
  const ownedProfiles = [];
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal?.throwIfAborted();
    const via = useArm64 ? 'arch-arm64' : 'chrome';
    const profile = (attempt === 1 && profileDir)
      ? profileDir
      : join(tmpdir(), 'bean-garden-canvas-exec-' + process.pid + '-' + Date.now() + '-' + attempt);
    ownedProfiles.push(profile);
    rmSync(profile, { recursive: true, force: true });
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    const port = await freePortImpl();
    const invocation = chromeSpawnInvocation(binary, chromeLaunchArgs({ port, profile }), { forceArm64: useArm64 });
    const output = createProcessOutput();
    log(`页面上下文浏览器启动：port=${port}；attempt=${attempt}/${maxAttempts}；via=${via}`);
    let child;
    try {
      child = spawnImpl(invocation.command, invocation.args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      lastError = new Error(formatDebugPortError({ port, lastError: 'spawn threw', spawnError: error, attempt, via, chromeOutput: '' }));
      log(lastError.message);
      if (useArm64) useArm64 = false;
      continue;
    }
    output.attach(child);
    child.on?.('error', (error) => { child.spawnError = error; });
    const stop = () => {
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 2000).unref?.();
    };
    const abort = () => { stop(); };
    signal?.addEventListener?.('abort', abort, { once: true });
    try {
      const version = await waitDebugPort(`http://127.0.0.1:${port}/json/version`, timeoutMs, {
        fetchImpl, sleep, now, child, output, port, attempt, via,
      });
      const cleanup = () => {
        signal?.removeEventListener?.('abort', abort);
        stop();
        scheduleProfileCleanup(ownedProfiles);
      };
      return { child, profile, port, version, stop: cleanup, via, attempt, output };
    } catch (error) {
      signal?.removeEventListener?.('abort', abort);
      stop();
      lastError = error;
      log(error?.message || String(error));
      const message = error?.message || '';
      if (useArm64 && (message.includes('spawn=') || /exit=\d+/.test(message) || /exit=none\//.test(message))) {
        useArm64 = false;
      }
    }
  }

  scheduleProfileCleanup(ownedProfiles);
  throw lastError || new Error('浏览器调试口未就绪');
}

class BrowserRpc {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.ws.onmessage = (message) => {
      let data;
      try { data = JSON.parse(typeof message.data === 'string' ? message.data : String(message.data)); }
      catch { return; }
      const pending = this.pending.get(data.id);
      if (!pending) return;
      this.pending.delete(data.id);
      if (data.error) pending.reject(new Error(pending.method + ': ' + data.error.message));
      else pending.resolve(data.result);
    };
  }

  call(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

function openWebSocket(url) {
  if (typeof WebSocket !== 'function') {
    throw new Error('当前 Node 没有 WebSocket，无法在页面上下文提交 /tool/exec');
  }
  const ws = new WebSocket(url);
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve(ws);
    ws.onerror = (event) => reject(new Error('浏览器调试连接失败：' + (event?.message || 'error')));
  });
}

export async function execCanvasInPage(session, path, body, signal, { chromePath, profileDir } = {}) {
  signal?.throwIfAborted();
  const binary = chromePath || findChromium();
  if (!binary) {
    throw new Error('本机没有可用的 Chrome / Edge，无法在页面上下文提交 /tool/exec。请安装 Google Chrome 后再试。');
  }
  const cookies = toCdpCookies(await session.jar.getCookies('https://www.doubao.com/'));
  if (!cookies.some(cookie => cookie.name === 'sessionid' || cookie.name === 'sid_tt')) {
    throw new Error('豆包工作登录 Cookie 不完整，无法在页面上下文提交 /tool/exec。');
  }
  const browser = await openCanvasDebugBrowser({ chromePath: binary, profileDir, signal });
  let rpc;
  try {
    rpc = new BrowserRpc(await openWebSocket(browser.version.webSocketDebuggerUrl));
    const { targetId } = await rpc.call('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await rpc.call('Target.attachToTarget', { targetId, flatten: true });
    const pageCall = (method, params) => rpc.call(method, params, sessionId);
    const pageEval = async (expression) => {
      const result = await pageCall('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result?.exceptionDetails) {
        const detail = result.exceptionDetails;
        throw new Error('页面执行失败：' + (detail.exception?.description ?? detail.text ?? 'exception').split('\n')[0]);
      }
      return result?.result?.value;
    };
    await pageCall('Network.enable', {});
    await pageCall('Page.enable', {});
    await pageCall('Network.setCookies', { cookies });
    await pageCall('Page.navigate', { url: 'https://www.doubao.com/chat/' });
    const ready = await pageEval(`(async () => {
      for (let i = 0; i < 40; i++) {
        await new Promise(resolve => setTimeout(resolve, 500));
        if (window.bdms) {
          await new Promise(resolve => setTimeout(resolve, 800));
          return { href: location.href, hasBdms: true };
        }
      }
      return { href: location.href, hasBdms: !!window.bdms };
    })()`);
    if (!ready?.hasBdms) throw new Error('豆包页面未加载保护脚本，无法提交 /tool/exec');
    const url = path + (path.includes('?') ? '&' : '?') + desktopQuery(session);
    const outcome = await pageEval(`(async () => {
      const url = ${JSON.stringify(url)};
      const body = ${JSON.stringify(JSON.stringify(body))};
      const response = await fetch(url, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'Agw-Js-Conv': 'str',
          Origin: location.origin,
          Referer: location.origin + '/',
        },
        body,
      });
      const text = await response.text();
      const headers = {};
      response.headers.forEach((value, name) => {
        headers[name] = /cookie|authorization|token/i.test(name) ? '[redacted]' : value;
      });
      return {
        status: response.status,
        contentType: response.headers.get('content-type') || '',
        body: text,
        headers,
      };
    })()`);
    const headers = new Headers(outcome.headers || {});
    return {
      status: outcome.status,
      contentType: outcome.contentType || headers.get('content-type') || '',
      body: outcome.body ?? '',
      headers,
      via: browser.via || 'page',
      port: browser.port,
      attempt: browser.attempt,
    };
  } finally {
    try { rpc?.close(); } catch {}
    try { browser.stop(); } catch {}
  }
}
