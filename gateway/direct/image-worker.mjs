// 图片直连工作进程。做法与 video-worker.mjs 相同：新建画布和对话，加一个图片节点，
// 用 /tool/exec 提交图片任务，再轮询到出图后把图片下载到本地。不创建聊天消息，不运行 Agent。
// 独立于视频工作进程，图片这边出错不会影响视频任务。
import {uploadAddress} from './upload-address.mjs';
import { randomBytes, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { DesktopSession, imagex, prepareHistoryUpload, crc32 } from './dist/session-probe.mjs';
import { canvasSubIdFromText, creationTaskId, creationTaskIdFromAsset, finishedWaitPayload, nextCreationTaskId, officialTaskId, officialVideoUrl } from '../src/official-video.mjs';
import { describeReferenceDataUrl, formatCanvasFailure, formatLocalCheck, formatVideoTaskFailure, stageForPath, upstreamRequestIds } from './http-diag.mjs';
import { execCanvasInPage, isEmptyCanvasResponse } from './canvas-page-exec.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import readline from 'node:readline';
import { ensureDesktopSession } from './desktop-session-cache.mjs';
import { assetFieldNames, imageNode, imageOperation, imageSourceFromAsset, imageSuffix } from './image-task.mjs';

const session = new DesktopSession({ profile: 'Default' });
const commandContext = new AsyncLocalStorage();
const oneshotSignal = process.argv[2] === 'serve' ? null : AbortSignal.timeout(process.argv[2] === 'submit' ? 70_000 : 300_000);
function activeSignal() {
  return commandContext.getStore()?.signal ?? oneshotSignal;
}
const canvasPath = '/creativity/canvas_workspace';
const id = /^[1-9][0-9]{0,29}$/;
const mediaHosts = ['doubao.com', 'bytecdn.cn', 'bytecdntp.com', 'bytefcdn.com', 'byteimg.com', 'douyin.com', 'douyinvod.com', 'volccdn.com', 'volces.com', 'ibytedtos.com', 'byteplus.com', 'tos-cn.com'];
const controllers = new Map();

async function uploadImage(reference) {
  const source = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(reference);
  if (!source) throw new Error(formatLocalCheck('reference image', '参考图片只支持 JPEG、PNG、WebP'));
  const [, format, encoded] = source;
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length < 12 || bytes.length > 10 * 1024 * 1024) throw new Error(formatLocalCheck('reference image', '参考图片大小不对，需在 10MB 以内'));
  const token = await prepareHistoryUpload(session, activeSignal());
  const { UploadAddress: address } = await imagex(session, token, 'ApplyImageUpload', {
    FileSize: String(bytes.length), FileExtension: format === 'jpeg' ? '.jpg' : '.' + format,
    NeedFallback: 'true', s: randomUUID().replaceAll('-', ''),
  }, undefined, activeSignal());
  const store = address.StoreInfos[0];
  await uploadBytes(address.UploadHosts[0], store, address.UploadHeader, bytes);
  const committed = await imagex(session, token, 'CommitImageUpload', {}, { SessionKey: address.SessionKey }, activeSignal());
  if (!committed.Results?.some(result => result.Uri === store.StoreUri && result.UriStatus === 2000)) {
    throw new Error(formatLocalCheck('reference image', '豆包没有确认参考图片上传成功'));
  }
  return store.StoreUri;
}

async function uploadBytes(host, store, uploadHeaders, bytes) {
  const uri = store.StoreUri;
  const url = uploadAddress(host, uri);
  const headers = new Headers(uploadHeaders);
  headers.delete('Cookie');
  headers.set('Authorization', store.Auth);
  headers.set('Content-CRC32', (crc32.default.buf(bytes) >>> 0).toString(16).padStart(8, '0'));
  headers.set('X-Storage-U', encodeURIComponent(session.uid));
  headers.set('Content-Type', 'application/octet-stream');
  const uploaded = await fetch(url, { method: 'POST', headers, body: bytes, redirect: 'error', signal: activeSignal() });
  const response = await uploaded.json();
  if (!uploaded.ok || response.code !== 2000 || String(response.data?.crc32).toLowerCase() !== headers.get('Content-CRC32')) {
    throw new Error(formatLocalCheck('reference upload', '豆包没有确认参考图片上传'));
  }
}

async function readCanvasHttp(path, req) {
  const fullPath = canvasPath + path;
  const stage = stageForPath(fullPath);
  const response = await session.request(fullPath, { req }, activeSignal(), {}, {}, { stage });
  const contentType = response.headers.get('content-type') || '';
  const text = await response.text();
  const http = { status: response.status, contentType, body: text, headers: response.headers, method: 'POST', path: fullPath, stage };
  if (path === '/tool/exec' && isEmptyCanvasResponse(http.status, text)) {
    console.error('豆包 /tool/exec 返回空 200，改由页面上下文提交');
    const page = await execCanvasInPage(session, fullPath, { req }, activeSignal());
    return {
      status: page.status, contentType: page.contentType, body: page.body, headers: page.headers,
      method: 'POST', path: fullPath, stage, via: 'page',
      pageContext: { via: page.via || 'page', port: page.port, attempt: page.attempt },
    };
  }
  return http;
}

async function call(path, req, trace) {
  const http = await readCanvasHttp(path, req);
  if (trace) {
    trace.upstreamIds = upstreamRequestIds(http.headers);
    if (path === '/tool/exec') {
      trace.toolExecEmpty200 = http.via === 'page';
      if (http.pageContext) trace.pageContext = http.pageContext;
    }
  }
  const text = http.body;
  let result;
  try { result = JSON.parse(text); }
  catch (parseError) {
    if (!(parseError instanceof SyntaxError)) throw parseError;
    throw new Error(formatCanvasFailure(path, 'invalid JSON', http));
  }
  if (!result || typeof result !== 'object' || result.code !== 0 || !result.data) {
    const code = result && typeof result === 'object' ? (result.code ?? 'missing') : 'missing';
    throw new Error(formatCanvasFailure(path, `code ${code}`, http));
  }
  const rawId = canvasSubIdFromText(text);
  if (rawId && result.data.task_snapshot) result.data.task_snapshot.canvas_sub_id = rawId;
  return result.data;
}

async function get(job, extra = {}, trace) {
  return call('/doc/get', {
    canvas_workspace_id: job.canvasId, conversation_id: job.conversationId, ...extra,
  }, trace);
}

async function submit(prompt, requestId, options = {}) {
  const attachments = [];
  const references = [];
  for (const reference of options.images || []) {
    const described = describeReferenceDataUrl(reference);
    const uri = await uploadImage(reference);
    references.push(described);
    attachments.push({
      attachment_type: 1,
      image: { uri, ...(described.width && described.height ? { width: described.width, height: described.height } : {}) },
    });
  }
  const created = await call('/doc/create', { title: '豆园直连图片任务', create_new_conversation: true });
  const job = { canvasId: created.snapshot?.canvas_workspace_id, conversationId: created.conversation_id };
  if (!job.canvasId || !job.conversationId) throw new Error(formatLocalCheck('doc/create', '豆包没有返回画布和对话', { method: 'POST', path: canvasPath + '/doc/create' }));
  const state = await get(job, { need_idgen_session: true });
  if (!/^[a-zA-Z0-9]{1,50}$/.test(state.idgen_session)) throw new Error(formatLocalCheck('doc/get', '豆包没有分配节点编号', { method: 'POST', path: canvasPath + '/doc/get' }));
  job.itemId = `${randomBytes(4).toString('hex')}-${state.idgen_session}-0201`;
  const added = await call('/doc/actions', {
    canvas_workspace_id: job.canvasId, workspace_version: String(state.snapshot.version),
    actions: [{ type: 101, base_version: '0', target_item: imageNode(job.itemId, options.ratio) }],
  });
  const item = added.results?.[0]?.result_item;
  if (!added.is_success || item?.id !== job.itemId) throw new Error(formatLocalCheck('doc/actions', '豆包没有保存图片节点', { method: 'POST', path: canvasPath + '/doc/actions' }));
  const toolTrace = {};
  const accepted = await call('/tool/exec', {
    canvas_workspace_id: job.canvasId, workspace_version: String(added.workspace_version),
    biding_item: { ...item, version: Number(item.version) }, callback_args: randomUUID(),
    execute_request: {
      request_id: requestId,
      operation: imageOperation({ prompt, model: options.model, ratio: options.ratio, resolution: options.resolution, transparent: options.transparent }, attachments),
      canvas_context: { conversation_id: job.conversationId, trigger_scene: 'infinite_canvas_image_generator' },
    },
  }, toolTrace);
  const task = accepted.task_snapshot;
  if (!id.test(task?.canvas_sub_id) || ![1, 2, 3].includes(task.task_status)) {
    const reason = typeof task?.result_message === 'string' && task.result_message.trim() ? `：${task.result_message.trim().slice(0, 200)}` : '';
    throw new Error(formatLocalCheck('tool/exec', `豆包没有接受图片任务${reason}`, { method: 'POST', path: canvasPath + '/tool/exec' }));
  }
  const creation = creationTaskId(task?.creation_task_id) || creationTaskIdFromAsset(task);
  return {
    ...job,
    id: String(task.canvas_sub_id),
    ...(creation ? { creation_task_id: creation } : {}),
    diagnostics: {
      model: options.model || '',
      ratio: options.ratio || '',
      resolution: options.resolution || '',
      references,
      promptLength: String(prompt || '').length,
      toolExecEmpty200: toolTrace.toolExecEmpty200 === true,
      pageContext: toolTrace.pageContext || null,
      submitUpstreamIds: toolTrace.upstreamIds,
      submittedAt: Date.now(),
    },
  };
}

// 素材里没有现成地址时，用素材标识换取下载地址。这是豆包工作前端读取素材图片的同一个接口。
async function resolveImage(asset) {
  const source = imageSourceFromAsset(asset);
  if (source?.url) return source;
  if (source?.uri) {
    const data = await session.json('/alice/message/get_file_url', { uris: [source.uri], type: 'image', expire_second: 3600 }, activeSignal());
    const entry = data?.file_urls?.find(file => file.uri === source.uri) || data?.file_urls?.[0];
    const url = officialVideoUrl(entry?.main_url || entry?.back_url);
    if (url) return { url, field: source.field + ' 换取的地址' };
    throw new Error(formatLocalCheck('doc/get', `豆包没有给出图片的下载地址（素材标识来自 ${source.field}）`, { method: 'POST', path: '/alice/message/get_file_url' }));
  }
  throw new Error(formatLocalCheck('doc/get', `图片已生成，但素材里没有找到图片地址（素材字段：${assetFieldNames(asset) || '无'}）`, { method: 'POST', path: canvasPath + '/doc/get' }));
}

// 图片地址会跳转到豆包的图片服务器，逐跳跟随；每一跳都必须是 https 且主机在豆包素材范围内。
async function followImageRedirects(url) {
  let address = new URL(url);
  for (let hop = 0; hop < 4; hop++) {
    if (address.protocol !== 'https:' || address.username || address.password) throw new Error(formatLocalCheck('image download', '图片地址不是 https 地址'));
    if (!mediaHosts.some(suffix => address.hostname === suffix || address.hostname.endsWith('.' + suffix))) {
      throw new Error(formatLocalCheck('image download', `图片地址的主机不在豆包素材范围内：${address.hostname}`));
    }
    let response;
    try {
      response = await fetch(address, { redirect: 'manual', signal: activeSignal() });
    } catch (error) {
      const cause = error?.cause?.code || error?.cause?.message || error?.message || String(error);
      throw new Error(formatLocalCheck('image download', `图片下载连接失败（主机 ${address.hostname}，${cause}）`, { method: 'GET' }));
    }
    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get('location');
    if (!location) throw new Error(formatLocalCheck('image download', `图片地址跳转时没有给出新地址（HTTP ${response.status}）`, { method: 'GET'}));
    address = new URL(location, address);
  }
  throw new Error(formatLocalCheck('image download', '图片地址跳转次数过多', { method: 'GET' }));
}

async function download(url, target) {
  const temporary = target + '.part';
  const response = await followImageRedirects(url);
  if (!response.ok || !response.body) throw new Error(formatLocalCheck('image download', `图片下载失败（HTTP ${response.status}）`, { method: 'GET' }));
  let size = 0;
  const limit = new Transform({
    transform(chunk, encoding, callback) {
      size += chunk.length;
      callback(size > 64 * 1024 * 1024 ? new Error(formatLocalCheck('image download', '图片超过 64MB，已停止下载')) : null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal: activeSignal() });
    const file = await open(temporary);
    let suffix = '';
    try {
      const header = Buffer.alloc(16);
      await file.read(header);
      suffix = imageSuffix(header);
    } finally {
      await file.close();
    }
    if (!suffix) throw new Error(formatLocalCheck('image download', '下载到的内容不是 PNG、JPG、WebP 或 GIF 图片'));
    await rename(temporary, target + suffix);
    return suffix;
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function waitForImage(job, target) {
  let creation = '';
  while (!activeSignal().aborted) {
    const pollTrace = {};
    const result = await get(job, { item_ids: [job.itemId] }, pollTrace);
    const item = Object.values(result.snapshot?.doc?.items || {}).find(value => value.id === job.itemId);
    const asset = item?.asset;
    creation = nextCreationTaskId(creation, asset);
    if ([3, 4].includes(asset?.status)) {
      throw new Error(formatVideoTaskFailure(asset.gen_task_info, {
        officialTaskId: officialTaskId(job.id, { conversationId: job.conversationId || job.conversation_id }),
        creationTaskId: creation,
        submitUpstreamIds: job.diagnostics?.submitUpstreamIds,
        pollUpstreamIds: pollTrace.upstreamIds,
      }));
    }
    if (asset?.status === 2) {
      const source = await resolveImage(asset);
      const suffix = await download(source.url, target);
      return { ...finishedWaitPayload(source.url, creation), file: target + suffix, source: source.field };
    }
    await delay(8000, undefined, { signal: activeSignal() });
  }
}

async function runCommand(command, input, signal) {
  await ensureDesktopSession(session, signal);
  if (command === 'ready') return { ready: true };
  if (command === 'submit') return submit(input.prompt, input.requestId, input.options);
  if (command === 'wait') {
    const done = await waitForImage(input.job, input.target);
    return { official_url: done.official_url, creation_task_id: done.creation_task_id, file: done.file, source: done.source };
  }
  throw new Error(formatLocalCheck('worker command', '图片工作进程只接受 submit 或 wait'));
}

function writeMessage(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

async function serve() {
  writeMessage({ event: 'listening' });
  const rl = readline.createInterface({ input: process.stdin });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let message;
    try { message = JSON.parse(line); }
    catch {
      writeMessage({ ok: false, error: formatLocalCheck('worker command', '工作进程收到的请求不是合法 JSON') });
      continue;
    }
    const requestId = message.id;
    if (message.command === 'abort') {
      controllers.get(requestId)?.abort();
      continue;
    }
    const timeoutMs = Number(message.timeoutMs) || (message.command === 'submit' ? 70_000 : 300_000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    controllers.set(requestId, controller);
    const payload = message.payload || {};
    commandContext.run({ signal: controller.signal }, async () => {
      try {
        const result = await runCommand(message.command, payload, controller.signal);
        writeMessage({ id: requestId, ok: true, result });
      } catch (error) {
        writeMessage({ id: requestId, ok: false, error: error.message || String(error) });
      } finally {
        clearTimeout(timer);
        controllers.delete(requestId);
      }
    });
  }
}

async function oneshot() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input = JSON.parse(Buffer.concat(chunks).toString());
  const result = await runCommand(process.argv[2], input, activeSignal());
  console.log(JSON.stringify(result));
}

try {
  if (process.argv[2] === 'serve') await serve();
  else await oneshot();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
