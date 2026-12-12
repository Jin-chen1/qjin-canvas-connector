// Q金画布连接器专有：线上画布要求飞书登录。这里用 Electron 的会话实现登录窗口、登录状态的保存，
// 以及带登录的请求，交给 feishu-session.mjs 使用。登录状态保存在连接器自己的会话分区里，与豆包工作无关。
import {BrowserWindow, session} from 'electron';
import {createLoginSession} from './feishu-session.mjs';

export function createFeishuLogin({partition, base, device, isOnline, log, onChange}) {
  const ses = session.fromPartition(partition);
  // 登录窗口只用来登录：页面里没有本机能力，网页申请的通知、摄像头等权限一律不给。
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);

  const core = createLoginSession({
    base, device,
    isOnline,
    transport: (url, init) => ses.fetch(url, init),
    cookies: {
      get: (url, name) => ses.cookies.get({url, name}),
      set: cookie => ses.cookies.set(cookie),
    },
    clearCookies: () => ses.clearStorageData({storages: ['cookies']}),
    openWindow: ({url, parent}) => {
      const win = new BrowserWindow({
        ...(parent && !parent.isDestroyed() ? {parent} : {}),
        width: 1000, height: 760, minWidth: 760, minHeight: 560,
        title: '登录飞书 — Q金画布连接器',
        show: false,
        autoHideMenuBar: true,
        backgroundColor: '#ffffff',
        webPreferences: {partition, contextIsolation: true, nodeIntegration: false, sandbox: true},
      });
      win.removeMenu();
      win.setMenuBarVisibility(false);
      // 窗口标题保持固定，不让网页的标题覆盖
      win.on('page-title-updated', event => event.preventDefault());
      // 登录过程可能打开新窗口（例如扫码登录）：地址是网页的在当前窗口里打开，其它的一律拦下。
      win.webContents.setWindowOpenHandler(({url: target}) => {
        if (/^https?:/i.test(target)) void win.loadURL(target);
        return {action: 'deny'};
      });
      win.webContents.on('will-navigate', (event, target) => {
        if (!/^https?:/i.test(target)) event.preventDefault();
      });
      win.webContents.on('did-navigate', (_event, target) => {
        try { log(`登录窗口打开：${new URL(target).host}`); } catch {}
      });
      win.webContents.on('did-fail-load', (_event, code, description, target) => {
        log(`登录窗口加载失败：HTTP ${code} ${String(description || '').slice(0, 80)}（${safeHost(target)}）`);
      });
      win.once('ready-to-show', () => win.show());
      win.loadURL(url);
      return {
        closed: new Promise(resolve => win.once('closed', resolve)),
        close: () => { if (!win.isDestroyed()) win.close(); },
        focus: () => { if (!win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } },
      };
    },
    onState: onChange,
    log,
  });

  return {
    fetchFor: core.fetchFor,
    view: core.view,
    check: core.check,
    ready: core.ready,
    logout: core.logout,
    login: core.login,
  };
}

function safeHost(url) {
  try { return new URL(url).host; } catch { return ''; }
}
