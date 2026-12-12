import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const appPath = '/app/app_17es7edc1d9';
export const DEFAULT_CANVAS_BASE_URL = `https://saasuniversity.feishuapp.com${appPath}`;
const defaultBases = new Set([DEFAULT_CANVAS_BASE_URL, `https://saasuniversity.feishu.link${appPath}`]);
// 可连接的画布：金宝无限画布（两个域名）和 Q金画布迁移版
// 连接器只连接 Q金画布迁移版；第二项是本机开发地址，用来在本机联调
const allowedBases = new Set(['https://bytedance.feishuapp.com/app/app_17kq7dgcxh9', 'http://localhost:8080/app/app_17kq7dgcxh9']);
export const PAIR_FILE = 'paired-binding.json';
/** 除最近配对的画布外，其余画布的绑定各存一个文件，放在这个子目录里 */
export const BINDINGS_DIR = 'bindings';
const messages = {
  LINK_INVALID: '配对链接无效，请回到画布重新发起连接。',
  PAIR_INVALID: '配对码无效，请回到画布重新发起连接。',
  PAIR_EXPIRED: '配对码已过期，请回到画布重新发起连接。',
  PAIR_USED: '配对码已被使用，请回到画布重新发起连接。',
  DEVICE_BOUND_ELSEWHERE: '这台电脑仍绑定在另一个账号。可以在原账号解绑本机后重新连接，或直接在目标账号重新发起配对申请换绑。',
  PAIR_TRANSFER_PENDING: '正在等待原账号或主管理批准设备换绑。',
  PAIR_TRANSFER_BUSY: '旧账号仍有任务在处理，结束后将重试换绑。',
  PAIR_TRANSFER_UNAVAILABLE: '换绑申请已失效或旧连接不匹配，请从目标账号重新发起配对。',
  NETWORK: '暂时无法连接画布。请检查网络，再从画布点击唤起重试。',
  RESPONSE_INVALID: '画布返回的账号或设备信息不匹配，未保存配对。',
  SAVE_FAILED: '无法保存新凭据，请检查连接器数据目录权限后重试。',
  LOCAL_IDENTITY: '无法读取本机原有的画布身份。请先检查本地设备记录，再发起配对。',
  WORKER_BUSY: '画布执行器还有任务在处理或回传，请等任务结束后重新连接本机。',
  DEVICE_BANNED: '这台电脑已被禁止连接 Q金画布。',
};
export class PairError extends Error {
  constructor(code, detail = '') { super(messages[code]); this.code = code; this.detail = detail; }
}

function trustedBase(value) {
  const base = typeof value === 'string' ? value.replace(/\/$/, '') : '';
  return allowedBases.has(base) ? base : '';
}
function identifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 100 && !/\s/.test(value);
}

export function parsePairLink(raw) {
  const invalid = () => new PairError('LINK_INVALID');
  if (typeof raw !== 'string' || raw.length > 2048 || !/^qjin-canvas:\/\/pair\/?\?/i.test(raw) || raw.includes('#')) throw invalid();
  const { searchParams } = new URL(raw);
  const base = trustedBase(searchParams.get('base'));
  const code = searchParams.get('code');
  if (!base || !/^[A-Za-z0-9_-]{43}$/.test(code || '') ||
      searchParams.getAll('base').length !== 1 || searchParams.getAll('code').length !== 1 ||
      [...searchParams].length !== 2) throw invalid();
  return { base, code };
}

function pairedPath(dataDir) { return path.join(dataDir, 'canvas-worker', PAIR_FILE); }
function validToken(token) { return typeof token === 'string' && /^dbwd_[\w-]+$/.test(token); }

/** 确认配对时显示的画布名称：金宝画布沿用原来的叫法，其它画布用画布自己报上来的名称 */
export function canvasLabel(base, tenantName) {
  if (defaultBases.has(trustedBase(base))) return '金宝无限画布';
  return String(tenantName || '').slice(0, 120) || '画布';
}

/** 同一个画布在不同域名下算同一个画布，按应用路径区分 */
function bindingKey(baseUrl) {
  let app = '';
  try { app = new URL(baseUrl).pathname; } catch {}
  app = app.replace(/^\/+|\/+$/g, '');
  return (app || createHash('sha256').update(baseUrl).digest('hex').slice(0, 16)).replace(/[^A-Za-z0-9_-]/g, '_');
}

function toBinding(raw) {
  if (!raw || !validToken(raw.token) || !trustedBase(raw.baseUrl) ||
      !['workerId', 'deviceId', 'userId', 'tenantId'].every(key => identifier(raw[key]))) {
    throw new PairError('LOCAL_IDENTITY');
  }
  // 账号目录按「画布应用 + 组织 + 账号」隔离；金宝画布的取值与原来写死的常量相同
  let scopeApp = appPath;
  try { scopeApp = new URL(raw.baseUrl).pathname.replace(/\/+$/, '') || appPath; } catch {}
  const ownerScope = createHash('sha256').update(JSON.stringify([scopeApp, raw.tenantId, raw.userId])).digest('hex');
  return { ...raw, ownerScope };
}

export function readPairedBinding(dataDir) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(pairedPath(dataDir), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw new PairError('LOCAL_IDENTITY'); }
  return toBinding(raw);
}

/** 本机已配对的全部画布，最近配对的排在第一个 */
export function listPairedBindings(dataDir, log = () => {}) {
  const bindings = [];
  const keys = new Set();
  const add = binding => {
    const key = bindingKey(binding.baseUrl);
    if (keys.has(key)) return;
    keys.add(key);
    bindings.push(binding);
  };
  const primary = readPairedBinding(dataDir);
  if (primary) add(primary);
  const dir = path.join(path.dirname(pairedPath(dataDir)), BINDINGS_DIR);
  let names = [];
  try { names = fs.readdirSync(dir); } catch (error) { if (error.code !== 'ENOENT') throw new PairError('LOCAL_IDENTITY'); }
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    try { add(toBinding(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')))); }
    catch { log(`画布绑定文件 ${name} 无法使用，已忽略`); }
  }
  return bindings;
}

/** 把一份内容写到指定文件：先写临时文件再改名，避免留下写了一半的文件 */
function writeSecretFile(file, content) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } catch {
    try { fs.unlinkSync(temp); } catch {}
    throw new PairError('SAVE_FAILED');
  }
}

export function pairingIdentity(dataDir, fallback, inherited = null) {
  let saved = readPairedBinding(dataDir);
  if (!saved) {
    try { saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'canvas-worker', 'identity.json'), 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw new PairError('LOCAL_IDENTITY');
      saved = inherited;
    }
  }
  if (saved !== null && (!identifier(saved?.deviceId) || !identifier(saved?.workerId))) throw new PairError('LOCAL_IDENTITY');
  return saved ? { deviceId: saved.deviceId, workerId: saved.workerId } : { deviceId: fallback, workerId: fallback };
}

function saveBinding(dataDir, binding) {
  const file = pairedPath(dataDir), content = JSON.stringify(binding);
  try { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); }
  catch { throw new PairError('SAVE_FAILED'); }
  // 新绑定会替换主绑定文件。原主绑定属于另一个画布时先转存一份，那个画布才能继续接单
  let previous = null;
  try { previous = readPairedBinding(dataDir); } catch { /* 原文件读不出来时直接被新绑定替换 */ }
  const dir = path.join(path.dirname(file), BINDINGS_DIR);
  const copyFile = key => path.join(dir, key + '.json');
  const saveCopy = (key, content) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeSecretFile(copyFile(key), content);
  };
  if (previous && bindingKey(previous.baseUrl) !== bindingKey(binding.baseUrl)) {
    // 转存不成不算配对失败：此时那个画布只是暂时离线，下次在它那边重新配对即可
    try { saveCopy(bindingKey(previous.baseUrl), JSON.stringify(previous)); } catch {}
  }
  writeSecretFile(file, content);
  // 再按画布各存一份，主绑定被别的画布替换后仍能找回这一份
  try { saveCopy(bindingKey(binding.baseUrl), content); } catch {}
}

async function request(fetchImpl, base, action, body, credential) {
  let response, result;
  try {
    response = await fetchImpl(`${base}/api/canvas/doubao/pairing/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json',
        ...(credential ? { Authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    result = await response.json();
  } catch (error) { throw new PairError('NETWORK', String(error?.message || error).slice(0, 120)); }
  if (!response.ok || result?.success !== true) {
    const code = result?.error;
    throw new PairError(['PAIR_INVALID', 'PAIR_EXPIRED', 'PAIR_USED', 'DEVICE_BOUND_ELSEWHERE', 'DEVICE_BANNED',
      'PAIR_TRANSFER_PENDING', 'PAIR_TRANSFER_BUSY', 'PAIR_TRANSFER_UNAVAILABLE'].includes(code) ? code : 'NETWORK',
      `HTTP ${response.status} ${code || ''}`.trim());
  }
  return result;
}

export async function pairCanvasDevice({ raw, dataDir, identity, confirm, sourceCredential = null,
  beforeExchange = () => () => {}, onTransferWait = () => {}, wait = delay, fetchImpl = fetch }) {
  const { base, code } = parsePairLink(raw);
  const { deviceId, workerId } = identity;
  if (!identifier(deviceId) || !identifier(workerId)) throw new PairError('LOCAL_IDENTITY');
  const payload = { code, deviceId, deviceName: 'Q金画布连接器（Mac）' };
  const credential = /^dbwd_[\w-]{43}$/.test(sourceCredential || '') ? sourceCredential : null;
  const preview = await request(fetchImpl, base, 'preview', payload, credential);
  if (!identifier(preview.userId) || !identifier(preview.tenantId)) throw new PairError('RESPONSE_INVALID');
  const account = {
    userId: preview.userId, tenantId: preview.tenantId,
    userName: typeof preview.userName === 'string' ? preview.userName.slice(0, 120) : '',
    tenantName: typeof preview.tenantName === 'string' ? preview.tenantName.slice(0, 120) : '',
  };
  if (preview.transferFrom !== undefined) {
    const old = preview.transferFrom;
    if (!credential || !identifier(old?.userId) || old.userId === account.userId ||
        typeof old.userName !== 'string' || !old.userName) throw new PairError('RESPONSE_INVALID');
    account.transferFrom = { userId: old.userId, userName: old.userName.slice(0, 120) };
  }
  if (!await confirm(account)) return null;
  const deadline = Date.parse(preview.expiresAt);
  const checkExpiry = () => {
    if (!Number.isFinite(deadline) || deadline <= Date.now()) throw new PairError('PAIR_EXPIRED');
  };
  checkExpiry();
  if (account.transferFrom) {
    for (;;) {
      const result = await request(fetchImpl, base, 'transfer-request', payload, credential);
      if (result.approved === true) break;
      if (result.approved !== false) throw new PairError('RESPONSE_INVALID');
      onTransferWait('approval');
      await wait(2500);
      checkExpiry();
    }
  }
  let retries = 0;
  for (;;) {
    let resume, saved = false, waitReason;
    try {
      resume = await beforeExchange();
      const result = await request(fetchImpl, base, 'exchange', { ...payload, workerId },
        account.transferFrom ? credential : null);
      if (result.apiVersion !== 1 || !trustedBase(result.baseUrl) || !validToken(result.token) ||
          !identifier(result.workerId) || result.binding?.workerId !== result.workerId ||
          (!account.transferFrom && result.workerId !== workerId && !preview.recovering) ||
          result.binding?.deviceId !== deviceId || result.binding?.userId !== account.userId ||
          result.binding?.tenantId !== account.tenantId) throw new PairError('RESPONSE_INVALID');
      saveBinding(dataDir, { deviceId, workerId: result.workerId, userId: account.userId, tenantId: account.tenantId,
        token: result.token, baseUrl: base });
      saved = true;
      return account;
    } catch (error) {
      if (!account.transferFrom) throw error;
      if (error.code === 'PAIR_TRANSFER_BUSY' || error.code === 'WORKER_BUSY') waitReason = 'busy';
      else if (error.code === 'NETWORK' && retries++ < 2) waitReason = 'network';
      else throw error;
    } finally {
      if (!saved) resume?.();
    }
    onTransferWait(waitReason);
    await wait(2500);
    if (waitReason !== 'network') checkExpiry();
  }
}
