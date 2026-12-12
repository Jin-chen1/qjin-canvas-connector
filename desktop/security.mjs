// 连接器自保护。只对对外发布的安装包生效（见 build-flag.mjs）。
// 启动时和运行中定期检查：程序有没有被拆开或改动、是不是挂着调试器运行、云端有没有登记过这台电脑。
// 一旦确认，就把机器码和原因上报云端，然后删除本程序和自己的数据目录。
// 只删除 Q金画布连接器自己的文件，不碰电脑上的其它内容。
import fs from 'node:fs';
import path from 'node:path';
import {app, dialog} from 'electron';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {log, logError} from './logger.mjs';
import {readPairedBinding} from '../gateway/src/canvas-pairing.mjs';
import {RELEASE_BUILD} from './build-flag.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const CLOUD_BASE = 'https://bytedance.feishuapp.com/app/app_17kq7dgcxh9';
const BUNDLE_ID = '<string>cn.beangarden.qjinconnector</string>';
const DATA_DIR_NAME = 'qjin-canvas-connector';
// Electron 把「保险丝」开关写成一串固定开头的字符，紧跟在界面框架程序里。
const FUSE_SENTINEL = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX';
// 保险丝顺序：0 允许当作普通脚本运行、1 加密 Cookie、2 允许 NODE_OPTIONS、3 允许调试参数、4 校验程序包完整性、5 只从程序包加载。
// 发布包应当是：0、2、3 关闭，4、5 打开。
const FUSE_EXPECTED = {0: '0', 2: '0', 3: '0', 4: '1', 5: '1'};
const DEBUG_SWITCHES = ['inspect', 'inspect-brk', 'inspect-port', 'remote-debugging-port', 'remote-debugging-pipe', 'debug-brk'];

export function isBannedError(error) {
  return error?.code === 'DEVICE_BANNED';
}

function sha256(file) {
  try { return createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
  catch { return ''; }
}

/** 本程序的安装包目录（以 .app 结尾）；不是本程序时返回 null */
function ownBundle() {
  let dir = path.dirname(process.execPath);
  while (path.dirname(dir) !== dir) {
    if (!dir.endsWith('.app')) { dir = path.dirname(dir); continue; }
    try {
      return fs.readFileSync(path.join(dir, 'Contents', 'Info.plist'), 'utf8').includes(BUNDLE_ID) ? dir : null;
    } catch { return null; }
  }
  return null;
}

/** 程序应当从安装包里启动；被拆开后直接运行源码时在这里发现 */
function runModeIssue() {
  if (!app.isPackaged) return '程序不是从安装包启动的';
  if (!/[\\/]app\.asar$/.test(app.getAppPath())) return '程序不是从安装包里加载的';
  return '';
}

/** 正常使用不会带调试参数启动 */
function debugIssue() {
  const switches = process.argv.slice(1).filter(arg => /^--/.test(arg)).map(arg => arg.slice(2).split('=')[0]);
  for (const name of DEBUG_SWITCHES) {
    if (switches.includes(name) || app.commandLine.hasSwitch(name)) return `启动参数带有调试开关 --${name}`;
  }
  if (/--inspect|--debug-brk/.test(process.env.NODE_OPTIONS || '')) return '运行环境要求开启调试';
  if (process.env.ELECTRON_RUN_AS_NODE) return '程序被当作普通脚本运行';
  return '';
}

/** 安装包里放在程序包之外的文件（直连模块等）是否与打包时一致 */
function unpackedIssue() {
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(root, 'integrity.json'), 'utf8')); } catch { return ''; }
  const base = path.join(process.resourcesPath || '', 'app.asar.unpacked');
  for (const [name, expected] of Object.entries(manifest)) {
    if (sha256(path.join(base, name)) !== expected) return `程序包外的文件被改动：${name}`;
  }
  return '';
}

function findFuseWire(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size, step = 16 * 1024 * 1024, overlap = 128;
    for (let offset = 0; offset < size; offset += step) {
      const chunk = Buffer.alloc(Math.min(step + overlap, size - offset));
      fs.readSync(fd, chunk, 0, chunk.length, offset);
      const at = chunk.indexOf(FUSE_SENTINEL);
      if (at < 0 || at + FUSE_SENTINEL.length + 80 > chunk.length) continue;
      // 固定开头的 32 个字符之后是版本标记（32 个字符），再后面依次是各个开关的取值。
      // 固定开头的 32 个字符之后依次是：版本号（1 个字节，当前为 1）、开关个数（1 个字节）、各个开关的取值（各 1 个字节，0 或 1）
      const head = chunk.subarray(at + 32, at + 32 + 34);
      const count = head[1];
      const bits = chunk.subarray(at + 34, at + 34 + count).toString('latin1');
      return head[0] === 1 && count >= 6 && /^[01]+$/.test(bits) ? bits : '';
    }
  } catch { /* 读不到时按无法判断处理 */ }
  finally { fs.closeSync(fd); }
  return '';
}

/** 界面框架程序里的保险丝开关是否还是发布时的状态；读不到开关时不做判断 */
function fuseIssue() {
  if (process.platform !== 'darwin') return '';
  const file = path.join(process.resourcesPath || '', '..', 'Frameworks', 'Electron Framework.framework', 'Electron Framework');
  if (!fs.existsSync(file)) return '';
  const bits = findFuseWire(file);
  if (!bits) return '';
  for (const [index, expected] of Object.entries(FUSE_EXPECTED)) {
    if (bits[Number(index)] !== expected) return `程序的保险丝开关被改动（第 ${Number(index) + 1} 项）`;
  }
  return '';
}

function removeDirectory(dir) {
  if (!dir || !fs.existsSync(dir)) return true;
  try {
    fs.rmSync(dir, {recursive: true, force: true});
    return !fs.existsSync(dir);
  } catch (error) {
    logError(`无法删除 ${path.basename(dir)}`, error);
    return false;
  }
}

export function createGuard({device, dataDir, fetchImpl = fetch}) {
  let handled = false;
  const cloudBase = () => { try { return readPairedBinding(dataDir())?.baseUrl || CLOUD_BASE; } catch { return CLOUD_BASE; } };

  async function call(action, body) {
    try {
      // 线上画布要求飞书登录：fetchImpl 会带上连接器保存的登录（见 feishu-login.mjs）
      const response = await fetchImpl(`${cloudBase()}/api/canvas/doubao/security/${action}`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      const result = await response.json().catch(() => null);
      return response.ok && result?.success === true ? result : null;
    } catch (error) {
      log(`云端${action === 'report' ? '上报' : '核对'}没有完成：${error?.message || error}`);
      return null;
    }
  }

  /** 上报机器码，然后删除本程序和自己的数据目录，最后退出 */
  async function neutralize(reason, detail) {
    if (handled) return;
    handled = true;
    logError(`已停止运行：${reason}${detail ? `（${detail}）` : ''}`);
    try { await call('report', {deviceId: device, reason, detail: String(detail || '').slice(0, 500), appVersion: app.getVersion(), platform: process.platform}); } catch {}
    const dataDirPath = app.getPath('userData');
    // 数据目录只认连接器自己的那一个
    if (path.basename(dataDirPath) === DATA_DIR_NAME) removeDirectory(dataDirPath);
    // 程序放在只读位置（例如直接从安装镜像里运行）时删不掉，这时只退出
    removeDirectory(ownBundle());
    try {
      dialog.showMessageBoxSync({
        type: 'warning', title: 'Q金画布连接器', message: 'Q金画布连接器已停止运行并从这台电脑移除。',
        detail: '程序的文件不完整或已被改动。这台电脑的设备标识已登记，暂时不能重新安装使用。如有疑问请联系服务方。',
        buttons: ['知道了'],
      });
    } catch {}
    app.exit(1);
  }

  /** 检查一遍；发现问题并处理掉时返回 false */
  async function verify() {
    if (!RELEASE_BUILD || handled) return !handled;
    const banned = await call('check', {deviceId: device});
    if (banned?.banned === true) {
      await neutralize('DEVICE_BANNED', '云端已登记过这台电脑');
      return false;
    }
    const issue = runModeIssue() || debugIssue() || unpackedIssue() || fuseIssue();
    if (issue) {
      await neutralize('PROGRAM_CHANGED', issue);
      return false;
    }
    return true;
  }

  return {
    verify,
    /** 服务端明确拒绝这台电脑连接时调用 */
    banned(message) {
      return neutralize('DEVICE_BANNED', message || '画布拒绝了这台电脑的连接');
    },
    /** 运行中每隔几分钟再检查一次 */
    schedule() {
      if (!RELEASE_BUILD) return;
      const timer = setInterval(() => { verify().catch(() => {}); }, 5 * 60 * 1000);
      timer.unref?.();
    },
  };
}
