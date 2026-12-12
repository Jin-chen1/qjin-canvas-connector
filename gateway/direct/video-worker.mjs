import {uploadAddress} from './upload-address.mjs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { DesktopSession, imagex, prepareHistoryUpload, crc32, aws4 } from './dist/session-probe.mjs';
import { canvasSubIdFromText, creationTaskId, creationTaskIdFromAsset, finishedWaitPayload, nextCreationTaskId, officialTaskId } from '../src/official-video.mjs';
import { describeReferenceDataUrl, formatCanvasFailure, formatLocalCheck, formatVideoTaskFailure, stageForPath, upstreamRequestIds } from './http-diag.mjs';
import { execCanvasInPage, isEmptyCanvasResponse } from './canvas-page-exec.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import readline from 'node:readline';
import { ensureDesktopSession } from './desktop-session-cache.mjs';

const session = new DesktopSession({ profile: 'Default' });
const commandContext = new AsyncLocalStorage();
const oneshotSignal = process.argv[2] === 'serve' ? null : AbortSignal.timeout(process.argv[2] === 'submit' ? 70_000 : 300_000);
function activeSignal() {
  return commandContext.getStore()?.signal ?? oneshotSignal;
}
const canvasPath = '/creativity/canvas_workspace';
const id = /^[1-9][0-9]{0,29}$/;
const uploadDiagnostics = [];

async function uploadImage(reference) {
  const source = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(reference);
  if (!source) throw new Error(formatLocalCheck('reference image', 'Expected a JPEG, PNG or WebP data URL'));
  const [, format, encoded] = source;
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length < 12 || bytes.length > 10 * 1024 * 1024) throw new Error(formatLocalCheck('reference image', 'Invalid image size'));
  const token = await prepareHistoryUpload(session, activeSignal());
  const { UploadAddress: address } = await imagex(session, token, 'ApplyImageUpload', {
    FileSize: String(bytes.length), FileExtension: format === 'jpeg' ? '.jpg' : '.' + format,
    NeedFallback: 'true', s: randomUUID().replaceAll('-', ''),
  }, undefined, activeSignal());
  const store = address.StoreInfos[0];
  await uploadBytes(address.UploadHosts[0], store, address.UploadHeader, bytes);
  const committed = await imagex(session, token, 'CommitImageUpload', {}, { SessionKey: address.SessionKey }, activeSignal());
  if (!committed.Results?.some(result => result.Uri === store.StoreUri && result.UriStatus === 2000)) {
    throw new Error(formatLocalCheck('reference image', 'Doubao did not commit the reference image'));
  }
  return { attachment_type: 1, image: { uri: store.StoreUri } };
}

async function uploadBytes(host, store, uploadHeaders, bytes) {
  const uri = store.StoreUri;
  const url = uploadAddress(host, uri);
  uploadDiagnostics.push(host);
  const headers = new Headers(uploadHeaders);
  headers.delete('Cookie');
  headers.set('Authorization', store.Auth);
  headers.set('Content-CRC32', (crc32.default.buf(bytes) >>> 0).toString(16).padStart(8, '0'));
  headers.set('X-Storage-U', encodeURIComponent(session.uid));
  headers.set('Content-Type', 'application/octet-stream');
  const uploaded = await fetch(url, { method: 'POST', headers, body: bytes, redirect: 'error', signal: activeSignal() });
  const response = await uploaded.json();
  if (!uploaded.ok || response.code !== 2000 || String(response.data?.crc32).toLowerCase() !== headers.get('Content-CRC32')) {
    throw new Error(formatLocalCheck('reference upload', 'Doubao did not verify the reference upload'));
  }
}

async function vod(token, action, params, body) {
  const url = new URL('/top/v1', 'https://www.doubao.com');
  url.search = new URLSearchParams({ Action: action, Version: '2020-11-19', SpaceName: token.service_id, ...params });
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const credentials = token.upload_auth_token;
  const signed = aws4.default.sign({
    host: url.host, path: url.pathname + url.search, method: payload ? 'POST' : 'GET',
    service: 'vod', region: 'cn-north-1', body: payload,
    headers: payload ? { 'Content-Type': 'application/json', 'X-Amz-Content-Sha256': createHash('sha256').update(payload).digest('hex') } : {},
    extraHeadersToIgnore: { host: true, 'content-type': true, 'content-length': true },
  }, { accessKeyId: credentials.access_key, secretAccessKey: credentials.secret_key, sessionToken: credentials.session_token });
  const response = await fetch(url, {
    method: signed.method, headers: { ...signed.headers, Cookie: await session.jar.getCookieString(url.href), Origin: url.origin, Referer: url.origin + '/' },
    body: payload, signal: activeSignal(), redirect: 'error',
  });
  const data = await response.json();
  if (!response.ok || !data.Result || data.ResponseMetadata?.Error) {
    throw new Error(formatLocalCheck('reference video', `Doubao ${action} rejected the reference video`));
  }
  return data.Result;
}

async function uploadVideo(reference) {
  const match = /^data:video\/mp4;base64,([A-Za-z0-9+/]+={0,2})$/.exec(reference);
  if (!match) throw new Error(formatLocalCheck('reference video', 'Expected an MP4 data URL'));
  const bytes = Buffer.from(match[1], 'base64');
  if (bytes.length < 12 || bytes.length > 10 * 1024 * 1024 || bytes.subarray(4, 8).toString() !== 'ftyp') {
    throw new Error(formatLocalCheck('reference video', 'Invalid reference MP4'));
  }
  const token = await session.json('/alice/resource/prepare_upload', { tenant_id: '4', scene_id: '133', resource_type: 4 }, activeSignal());
  const applied = await vod(token, 'ApplyUploadInner', { FileType: 'video', IsInner: '1', FileSize: String(bytes.length), FileExtension: '.mp4', device_platform: 'web' });
  const node = applied.InnerUploadAddress?.UploadNodes?.[0];
  const store = node?.StoreInfos?.[0];
  if (!store) throw new Error(formatLocalCheck('reference video', 'Doubao did not provide a video upload address'));
  await uploadBytes(node.UploadHost, store, node.UploadHeader, bytes);
  const committed = await vod(token, 'CommitUploadInner', {}, { SessionKey: node.SessionKey, Functions: [] });
  const video = committed.Results?.[0];
  if (!/^[a-zA-Z0-9_-]+$/.test(video?.Vid || '')) throw new Error(formatLocalCheck('reference video', 'Doubao did not return a reference video ID'));
  await session.json('/alice/resource/register', {
    tenant_id: '5', scene_id: '148', resource_list: [{
      uri: `vod://${token.service_id}/${video.Vid}`, resource_type: 4,
      meta: { video_meta: { vid: video.Vid, custom_video_meta: {
        identifier: randomUUID(), file_name: 'reference.mp4', format: 'mp4', size_byte: bytes.length,
      } } },
    }],
  }, activeSignal());
  return { attachment_type: 2, video: { vid: video.Vid } };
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
    references.push(describeReferenceDataUrl(reference));
    attachments.push(await uploadImage(reference));
  }
  for (const reference of options.videos || []) {
    references.push(describeReferenceDataUrl(reference));
    attachments.push(await uploadVideo(reference));
  }
  const created = await call('/doc/create', { title: '豆园直连视频任务', create_new_conversation: true });
  const job = { canvasId: created.snapshot?.canvas_workspace_id, conversationId: created.conversation_id };
  if (!job.canvasId || !job.conversationId) throw new Error(formatLocalCheck('doc/create', 'Doubao did not return a canvas and conversation', { method: 'POST', path: canvasPath + '/doc/create' }));
  const state = await get(job, { need_idgen_session: true });
  if (!/^[a-zA-Z0-9]{1,50}$/.test(state.idgen_session)) throw new Error(formatLocalCheck('doc/get', 'Doubao did not assign a node namespace', { method: 'POST', path: canvasPath + '/doc/get' }));
  job.itemId = `${randomBytes(4).toString('hex')}-${state.idgen_session}-0201`;
  const targetItem = {
    id: job.itemId, type: 2, title: '视频', frame_id: '',
    transform: { x: 0, y: 0, width: 640, height: 360, rotation: 0, z_index: 0 },
    status: 1, version: 0, created_by: 1, ext: {},
    asset: { asset_key: '', asset_short_url: '', type: 2, status: 0, ext: {} },
  };
  const added = await call('/doc/actions', {
    canvas_workspace_id: job.canvasId, workspace_version: String(state.snapshot.version),
    actions: [{ type: 101, base_version: '0', target_item: targetItem }],
  });
  const item = added.results?.[0]?.result_item;
  if (!added.is_success || item?.id !== job.itemId) throw new Error(formatLocalCheck('doc/actions', 'Doubao did not save the video node', { method: 'POST', path: canvasPath + '/doc/actions' }));
  const toolTrace = {};
  const accepted = await call('/tool/exec', {
    canvas_workspace_id: job.canvasId, workspace_version: String(added.workspace_version),
    biding_item: { ...item, version: Number(item.version) }, callback_args: randomUUID(),
    execute_request: {
      request_id: requestId,
      operation: {
        canvas_type: 50, generate_type: 1, prompt, use_model: options.model,
        attachments: attachments.length ? attachments : undefined,
        // 720p omits resolution, same payload as before. Flash 480p sets options.resolution
        // because this canvas operation has no separate resolution control (model, ratio, duration).
        video_param: { duration: options.seconds ?? 5, ratio: options.ratio ?? '16:9', ...(options.resolution ? { resolution: options.resolution } : {}) },
      },
      canvas_context: { conversation_id: job.conversationId, trigger_scene: 'infinite_canvas_video_generator' },
    },
  }, toolTrace);
  const task = accepted.task_snapshot;
  if (!id.test(task?.canvas_sub_id) || ![1, 2, 3].includes(task.task_status)) {
    throw new Error(formatLocalCheck('tool/exec', 'Doubao did not accept the video task', { method: 'POST', path: canvasPath + '/tool/exec' }));
  }
  const creation = creationTaskId(task?.creation_task_id) || creationTaskIdFromAsset(task);
  return {
    ...job,
    id: String(task.canvas_sub_id),
    ...(creation ? { creation_task_id: creation } : {}),
    diagnostics: {
      model: options.model || '',
      seconds: options.seconds ?? 5,
      ratio: options.ratio ?? '16:9',
      resolution: options.resolution || '720p',
      references,
      promptLength: String(prompt || '').length,
      toolExecEmpty200: toolTrace.toolExecEmpty200 === true,
      pageContext: toolTrace.pageContext || null,
      submitUpstreamIds: toolTrace.upstreamIds,
      submittedAt: Date.now(),
    },
  };
}

async function download(url, target) {
  const address = new URL(url);
  if (address.protocol !== 'https:' || address.username || address.password) throw new Error(formatLocalCheck('video download', 'Invalid media URL'));
  const suffixes = ['doubao.com', 'bytecdn.cn', 'bytecdntp.com', 'bytefcdn.com', 'byteimg.com', 'douyin.com', 'douyinvod.com', 'volccdn.com', 'volces.com', 'ibytedtos.com', 'byteplus.com', 'tos-cn.com'];
  if (!suffixes.some(suffix => address.hostname === suffix || address.hostname.endsWith('.' + suffix))) {
    throw new Error(formatLocalCheck('video download', `Unrecognized Doubao media host ${address.hostname}`));
  }
  const temporary = target + '.part';
  const response = await fetch(address, { redirect: 'error', signal: activeSignal() });
  if (!response.ok || !response.body) throw new Error(formatLocalCheck('video download', `Doubao video download failed (${response.status})`, { method: 'GET' }));
  let size = 0;
  const limit = new Transform({
    transform(chunk, encoding, callback) {
      size += chunk.length;
      callback(size > 100 * 1024 * 1024 ? new Error(formatLocalCheck('video download', 'Video exceeded download limit')) : null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal: activeSignal() });
    const file = await open(temporary);
    try {
      const header = Buffer.alloc(12);
      await file.read(header);
      if (header.subarray(4, 8).toString() !== 'ftyp') throw new Error(formatLocalCheck('video download', 'Doubao output is not a valid MP4'));
    } finally {
      await file.close();
    }
    await rename(temporary, target);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function waitForVideo(job, target) {
  let creation = '';
  while (!activeSignal().aborted) {
    const pollTrace = {};
    const result = await get(job, { item_ids: [job.itemId] }, pollTrace);
    const item = Object.values(result.snapshot?.doc?.items || []).find(value => value.id === job.itemId);
    const asset = item?.asset;
    creation = nextCreationTaskId(creation, asset);
    if ([3, 4].includes(asset?.status)) {
      const diagnostics = job.diagnostics && typeof job.diagnostics === 'object' ? job.diagnostics : {};
      const submittedAt = Number(diagnostics.submittedAt);
      throw new Error(formatVideoTaskFailure(asset.gen_task_info, {
        officialTaskId: officialTaskId(job.id, { conversationId: job.conversationId || job.conversation_id }),
        creationTaskId: creation,
        officialStatus: asset.status,
        officialItem: item,
        submitUpstreamIds: diagnostics.submitUpstreamIds,
        pollUpstreamIds: pollTrace.upstreamIds,
        model: diagnostics.model,
        seconds: diagnostics.seconds,
        ratio: diagnostics.ratio,
        resolution: diagnostics.resolution,
        references: diagnostics.references,
        promptLength: diagnostics.promptLength,
        toolExecEmpty200: diagnostics.toolExecEmpty200,
        pageContext: diagnostics.pageContext,
        elapsedMs: Number.isFinite(submittedAt) ? Math.max(0, Date.now() - submittedAt) : undefined,
      }));
    }
    if (asset?.status === 2) {
      const url = asset.video_info?.download_url;
      if (!url) throw new Error(formatLocalCheck('doc/get', 'Doubao video is ready but has no download URL', { method: 'POST', path: canvasPath + '/doc/get' }));
      await download(url, target);
      return finishedWaitPayload(url, creation);
    }
    await delay(8000, undefined, { signal: activeSignal() });
  }
}

const controllers = new Map();

async function runCommand(command, input, signal) {
  await ensureDesktopSession(session, signal);
  if (command === 'ready') return { ready: true };
  if (command === 'upload-only') {
    const before = uploadDiagnostics.length;
    for (const image of input.options?.images || []) await uploadImage(image);
    for (const video of input.options?.videos || []) await uploadVideo(video);
    const hosts = uploadDiagnostics.slice(before);
    return { uploaded: hosts.length, hosts, generationSubmitted: false };
  }
  if (command === 'submit') return submit(input.prompt, input.requestId, input.options);
  if (command === 'wait') {
    const done = await waitForVideo(input.job, input.target);
    return finishedWaitPayload(done?.official_url, done?.creation_task_id);
  }
  throw new Error(formatLocalCheck('worker command', 'Expected submit or wait'));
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
      writeMessage({ ok: false, error: formatLocalCheck('worker command', 'Invalid worker request') });
      continue;
    }
    const id = message.id;
    if (message.command === 'abort') {
      controllers.get(id)?.abort();
      continue;
    }
    const timeoutMs = Number(message.timeoutMs) || (message.command === 'submit' ? 70_000 : 300_000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    controllers.set(id, controller);
    const payload = message.payload || {};
    commandContext.run({ signal: controller.signal }, async () => {
      try {
        const result = await runCommand(message.command, payload, controller.signal);
        writeMessage({ id, ok: true, result });
      } catch (error) {
        writeMessage({ id, ok: false, error: error.message || String(error) });
      } finally {
        clearTimeout(timer);
        controllers.delete(id);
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
