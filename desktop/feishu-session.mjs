// Q金画布连接器专有：线上画布要求飞书登录。这里不依赖 Electron，只管三件事：
// 1. 判断和更新飞书登录状态；2. 需要时打开登录窗口；3. 让访问线上画布的请求带上登录，并保持防跨站凭据一致。
// 实际发请求、读写 cookie、打开窗口由 feishu-login.mjs 用 Electron 会话实现后传进来。
const CSRF_COOKIE = 'suda-csrf-token';
const CSRF_HEADER = 'x-suda-csrf-token';
const NOT_LOGGED_IN = new Set([301, 302, 303, 307, 308, 401, 403]);
const LOGIN_WINDOW_LIMIT_MS = 10 * 60 * 1000;

function poll(run, ms) {
  const timer = setInterval(run, ms);
  return () => clearInterval(timer);
}

/**
 * @param {object} options
 * @param {string} options.base 画布地址，判断登录状态、取用户名、打开登录窗口都从这里出发
 * @param {string} options.device 本机设备码，判断登录状态时带给画布
 * @param {(url: string) => boolean} options.isOnline 哪些地址需要飞书登录
 * @param {(url: string, init: object) => Promise<Response>} options.transport 实际发请求
 * @param {{get(url: string, name: string): Promise<Array<{value: string}>>, set(cookie: object): Promise<void>}} options.cookies
 * @param {() => Promise<void>} options.clearCookies
 * @param {(info: {url: string, parent?: object}) => {closed: Promise<void>, close(): void, focus(): void}} options.openWindow
 * @param {(state: string) => void} [options.onState] 登录状态变化时通知
 */
export function createLoginSession({
  base, device, isOnline, transport, cookies, clearCookies, openWindow,
  onState = () => {}, log = () => {}, now = Date.now, recheckMs = 5 * 60 * 1000, every = poll,
}) {
  // 判断是否已登录，用执行器的禁用名单查询接口：它不需要设备凭据，已登录时返回 success，没登录时请求会被跳到登录页。
  // 页面接口 auth/me 在线上登录后也出现过判断不出已登录的情况，不用它下结论。
  const probeUrl = `${base}/api/canvas/doubao/security/check`;
  const userUrl = `${base}/api/v1/auth/me`;
  let status = 'unknown', userName = '', error = '', checkedAt = 0, lastUnclear = '';
  let checking = null, opening = null;

  function set(next, name = userName, problem = '') {
    const changed = status !== next;
    status = next;
    userName = name;
    error = problem;
    if (changed) { log(`飞书登录状态：${next}`); onState(next); }
  }

  /** 判断不出来时（画布自己出错、返回的内容变了、请求没有完成）保留上次的判断；同一种情况只记一次日志 */
  function unclear(detail) {
    error = detail || '';
    if (!error || error === lastUnclear) return;
    lastUnclear = error;
    log(`飞书登录状态判断不出来：${error}`);
  }

  /** 已登录后取用户名，只用于显示；取不到就留空 */
  async function fetchUserName() {
    try {
      const response = await send(userUrl, { method: 'GET', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(8000) });
      const result = response.status === 200 ? await response.json().catch(() => null) : null;
      const data = result && typeof result === 'object' && result.data && typeof result.data === 'object' ? result.data : null;
      return String(data?.username || data?.name || '').slice(0, 120);
    } catch { return ''; }
  }

  /** 探测一次登录状态；同时只探测一次 */
  function check() {
    if (checking) return checking;
    checking = (async () => {
      try {
        const response = await send(probeUrl, {
          method: 'POST', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(8000),
          headers: {'Content-Type': 'application/json'}, body: JSON.stringify({deviceId: device}),
        });
        if (NOT_LOGGED_IN.has(response.status)) {
          lastUnclear = '';
          set('logged-out', '');
        } else if (response.status !== 200) {
          unclear(`HTTP ${response.status}`);
        } else {
          const result = await response.json().catch(() => null);
          if (result?.success === true) {
            lastUnclear = '';
            set('logged-in', userName || await fetchUserName());
          } else {
            unclear(`HTTP 200 ${response.headers.get('content-type') || ''}${typeof result?.error === 'string' ? ` ${result.error}` : ''}`.trim());
          }
        }
      } catch (problem) {
        // 探测请求没有完成（例如断网）：保留上次的判断
        unclear(problem?.message || String(problem));
      } finally { checkedAt = now(); }
    })().finally(() => { checking = null; });
    return checking;
  }

  /** 遇到画布的登录跳转时重新判断登录状态 */
  function redirected() { void check(); }

  async function send(url, init = {}) {
    let response;
    try {
      response = await transport(url, { ...init, credentials: 'include' });
    } catch (problem) {
      // Electron 会话发出的请求遇到跳转时不会给出 302 响应，而是直接报错；这里还原成普通请求的表现。
      if (!/redirect/i.test(String(problem?.message || problem))) throw problem;
      if (init.redirect === 'error') { redirected(); throw new TypeError('fetch failed'); }
      response = new Response(null, { status: 302 });
    }
    if (response.status >= 300 && response.status < 400) redirected();
    return response;
  }

  /** 画布接口要求 cookie 里的防跨站凭据与请求头同值：两者统一放在会话的 cookie 里，由会话自动带上 */
  async function syncCsrf(url, value) {
    // 登录窗口里的画布页面如果留下了同名 cookie，就沿用它的值，避免同时存在两个不同的值
    const chosen = (await cookies.get(url, CSRF_COOKIE))[0]?.value || value;
    await cookies.set({ url: new URL('/', url).href, name: CSRF_COOKIE, value: chosen });
    return chosen;
  }

  async function onlineFetch(input, init = {}) {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!isOnline(url)) throw new TypeError('登录状态只用于线上画布的请求');
    const headers = new Headers(init.headers);
    const csrf = headers.get(CSRF_HEADER);
    headers.delete('cookie');
    if (csrf) headers.set(CSRF_HEADER, await syncCsrf(url, csrf));
    const response = await send(url, { ...init, headers });
    // 下载素材时请求会自动跟随跳转；拿到的是网页而不是文件，说明被带到了登录页
    if (response.ok && !['manual', 'error'].includes(init.redirect) &&
        /^text\/html/i.test(response.headers.get('content-type') || '') && !/text\/html/i.test(headers.get('accept') || '')) {
      redirected();
      throw new Error('画布返回的是网页而不是文件，飞书登录可能已失效');
    }
    return response;
  }

  function view() {
    // 已登录的状态定期复查，登录过期后才能及时发现并暂停接单
    if (status === 'logged-in' && !checking && now() - checkedAt > recheckMs) void check();
    return { status, userName, error };
  }

  /** 现在能不能访问线上画布；判断不出来时按可以处理，由请求本身给出结果 */
  async function ready() {
    if (now() - checkedAt > Math.min(recheckMs, 60000)) await check();
    return status !== 'logged-out';
  }

  function login({ parent } = {}) {
    if (opening) { opening.focus(); return opening.done; }
    const handle = { focus: () => {}, done: null };
    opening = handle;
    handle.done = (async () => {
      await check();
      if (status === 'logged-in') return { ok: true };
      log('打开飞书登录窗口');
      // 登录窗口打开画布：没登录时画布会跳到飞书登录页，登录后回到画布
      const page = openWindow({ url: base, parent });
      handle.focus = () => page.focus();
      const stopPolling = every(() => {
        void check().then(() => { if (status === 'logged-in') page.close(); });
      }, 1000);
      const stopLimit = every(() => page.close(), LOGIN_WINDOW_LIMIT_MS);
      try {
        await page.closed;
        if (checking) await checking;
        log(status === 'logged-in' ? '飞书登录成功' : '飞书登录窗口已关闭，未登录');
        return { ok: status === 'logged-in' };
      } finally { stopPolling(); stopLimit(); }
    })().finally(() => { opening = null; });
    return handle.done;
  }

  async function logout() {
    await clearCookies();
    set('logged-out', '');
    checkedAt = now();
  }

  /** 访问线上画布时用它发请求；其它地址返回 undefined，照旧用普通请求 */
  function fetchFor(url) {
    return isOnline(url) ? onlineFetch : undefined;
  }

  return { fetchFor, view, check, ready, login, logout };
}
