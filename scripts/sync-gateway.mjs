#!/usr/bin/env node
// 从豆园源码复制连接器需要的模块（只读豆园，不改豆园），再套用连接器自己的少量改动。
// 豆园有更新时重新执行：npm run sync
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = process.env.BEAN_GARDEN_DIR ||
  path.join(root, '..', 'bean-garden-main', 'bean-garden-main');

// 只保留画布执行器用得到的模块：配对、领取任务、在豆包工作里生成、回传成片。
// 不包含豆园的本机接口服务、云端连接、授权、发码和更新。
const files = [
  'desktop/logger.mjs',
  'gateway/lib/cdp.mjs',
  'gateway/lib/doubao.mjs',
  'gateway/src/canvas-api.mjs',
  'gateway/src/canvas-pairing.mjs',
  'gateway/src/canvas-retry-result.mjs',
  'gateway/src/canvas-tasks.mjs',
  'gateway/src/canvas-worker.mjs',
  'gateway/src/cli-pool.mjs',
  'gateway/src/config.mjs',
  'gateway/src/direct-diag.mjs',
  'gateway/src/direct-image.mjs',
  'gateway/src/direct-pool.mjs',
  'gateway/src/direct-skill.mjs',
  'gateway/src/direct-video.mjs',
  'gateway/src/files.mjs',
  'gateway/src/official-video.mjs',
  'gateway/src/pending-recovery-log.mjs',
  'gateway/src/pool.mjs',
  'gateway/src/runtime.mjs',
  'gateway/src/shutdown-state.mjs',
  'gateway/src/skills.mjs',
  'gateway/src/sse.mjs',
  'gateway/src/video-wait.mjs',
  'gateway/src/video-worker-host.mjs',
];
const dirs = ['gateway/direct'];

// [原样文本, 替换成的文本]。原样文本找不到时直接报错，提醒豆园那边的写法变了。
const patches = {
  'gateway/src/canvas-pairing.mjs': [
    [
      "const allowedBases = new Set([...defaultBases, 'https://bytedance.feishuapp.com/app/app_17kq7dgcxh9']);",
      "// 连接器只连接 Q金画布迁移版；第二项是本机开发地址，用来在本机联调\n" +
      "const allowedBases = new Set(['https://bytedance.feishuapp.com/app/app_17kq7dgcxh9', 'http://localhost:8080/app/app_17kq7dgcxh9']);",
    ],
    ['!/^doubao-worker:\\/\\/pair\\/?\\?/i.test(raw)', '!/^qjin-canvas:\\/\\/pair\\/?\\?/i.test(raw)'],
    [
      "SAVE_FAILED: '无法保存新凭据，请检查豆园数据目录权限后重试。'",
      "SAVE_FAILED: '无法保存新凭据，请检查连接器数据目录权限后重试。'",
    ],
    ["deviceName: '豆园（Mac）'", "deviceName: 'Q金画布连接器（Mac）'"],
    // 配对时遇到「这台电脑已被禁用」要能识别出来（原来会被当成网络错误）
    [
      "    throw new PairError(['PAIR_INVALID', 'PAIR_EXPIRED', 'PAIR_USED', 'DEVICE_BOUND_ELSEWHERE',\n",
      "    throw new PairError(['PAIR_INVALID', 'PAIR_EXPIRED', 'PAIR_USED', 'DEVICE_BOUND_ELSEWHERE', 'DEVICE_BANNED',\n",
    ],
    [
      "  WORKER_BUSY: '画布执行器还有任务在处理或回传，请等任务结束后重新连接本机。',\n",
      "  WORKER_BUSY: '画布执行器还有任务在处理或回传，请等任务结束后重新连接本机。',\n" +
      "  DEVICE_BANNED: '这台电脑已被禁止连接 Q金画布。',\n",
    ],
  ],
  'gateway/src/canvas-worker.mjs': [
    ['deviceName: "豆园",', 'deviceName: "Q金画布连接器",'],
    // 文本任务：把当前豆包工作账号可用的文字模型随连接和心跳一起报给画布
    [
      '    maxConcurrent: pool?.generateVideo ? 2147483647 : 1,\n',
      '    maxConcurrent: pool?.generateVideo ? 2147483647 : 1,\n    textModels: textModelsOf(pool),\n',
    ],
    ['豆园暂不接单以免抢任务', '连接器暂不接单以免抢任务'],
    // 图片任务：豆园的执行器只处理视频，这里把图片任务转给连接器自己的 canvas-image.mjs
    [
      '} from "./canvas-tasks.mjs"\n',
      '} from "./canvas-tasks.mjs"\nimport { executeImageTask, isImageTask } from "./canvas-image.mjs"\nimport { executeTextTask, isTextTask, textModelsOf } from "./canvas-text.mjs"\n',
    ],
    [
      '    if (this.taskStates.has(task.taskId)) return\n    const state = { phase: "处理中"',
      '    if (this.taskStates.has(task.taskId)) return\n' +
      '    if (isTextTask(task) || this.unsavedDeliveries.get(task.taskId)?.kind === "text") return executeTextTask(this, task)\n' +
      '    if (isImageTask(task) || isImageTask(task, path.join(this.creds?.workDir || "", task.taskId)) ||\n' +
      '        this.unsavedDeliveries.get(task.taskId)?.kind === "image") return executeImageTask(this, task)\n' +
      '    const state = { phase: "处理中"',
    ],
    // 线上画布要求飞书登录：执行器按画布地址选用带登录的请求；参考素材是画布内的相对路径时补全地址
    ['binding = null, primary = false } = {}) {', 'binding = null, primary = false, fetchFor = null } = {}) {'],
    ['    this.binding = binding\n', '    this.fetchFor = fetchFor\n    this.binding = binding\n'],
    [
      '    this.api = new CanvasAPI({\n      baseUrl: this.baseUrl(),\n',
      '    this.api = new CanvasAPI({\n      baseUrl: this.baseUrl(),\n      fetchImpl: this.fetchFor?.(this.baseUrl()),\n',
    ],
    [
      'export async function downloadTaskAssets(task, destDir, log = () => {}) {',
      'export async function downloadTaskAssets(task, destDir, log = () => {}, options = {}) {',
    ],
    [
      '    url: asset.url,\n    type: asset.type,\n    name: `${index + 1}-${asset.type}`,\n',
      '    url: options.baseUrl && !/^[a-z][a-z0-9+.-]*:/i.test(asset.url) ? new URL(asset.url, options.baseUrl).href : asset.url,\n' +
      '    type: asset.type,\n    name: `${index + 1}-${asset.type}`,\n',
    ],
    ['  await downloadAll(files, destDir, log)\n  const ready', '  await downloadAll(files, destDir, log, options)\n  const ready'],
    [
      'await downloadTaskAssets(task, path.join(taskDir, "inputs"), (message) => this.log(message))',
      'await downloadTaskAssets(task, path.join(taskDir, "inputs"), (message) => this.log(message), { fetchFor: this.fetchFor, baseUrl: this.baseUrl() })',
    ],
  ],
  // 线上画布要求飞书登录：参考素材来自画布时，改用带登录的请求下载
  'gateway/src/files.mjs': [
    [
      'const r = await fetch(f.url, { signal: AbortSignal.timeout(600000) })',
      'const r = await (options.fetchFor?.(f.url) || fetch)(f.url, { signal: AbortSignal.timeout(600000) })',
    ],
  ],
  'gateway/src/canvas-api.mjs': [
    // 图片任务：连接器声明支持图片，上传时允许图片文件，并把「这台电脑已被禁用」列为绑定失效
    ['requiredCapabilities: ["deviceBindingV1"]', 'requiredCapabilities: ["deviceBindingV1", "imageTaskV1", "textTaskV1"]'],
    ['  "SERVER_UPGRADE_REQUIRED",\n])', '  "SERVER_UPGRADE_REQUIRED",\n  "DEVICE_BANNED",\n])'],
    ['  uploadFilename(file) {', '  uploadFilename(file, kind = "video") {'],
    [
      'if (!/\\.(mp4|webm|mov)$/i.test(sniffed)) {',
      'if (!(kind === "image" ? /\\.(png|jpg|webp)$/i : /\\.(mp4|webm|mov)$/i).test(sniffed)) {',
    ],
    ['  async upload(taskId, file, signal) {', '  async upload(taskId, file, signal, kind = "video") {'],
    ['const filename = this.uploadFilename(file)', 'const filename = this.uploadFilename(file, kind)'],
    [
      'const mime = filename.endsWith(".webm") ? "video/webm" : filename.endsWith(".mov") ? "video/quicktime" : "video/mp4"',
      'const mime = kind === "image"\n' +
      '        ? ({ ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp" })[path.extname(filename).toLowerCase()] || "image/jpeg"\n' +
      '        : filename.endsWith(".webm") ? "video/webm" : filename.endsWith(".mov") ? "video/quicktime" : "video/mp4"',
    ],
    // 线上画布要求飞书登录：请求可以换成连接器自己的登录会话（见 desktop/feishu-login.mjs）
    [
      'requestTimeoutMs = 30000, uploadTimeoutMs = 180000, routes = DEFAULT_ROUTES } = {}) {',
      'requestTimeoutMs = 30000, uploadTimeoutMs = 180000, routes = DEFAULT_ROUTES, fetchImpl = fetch } = {}) {',
    ],
    ['    this.routes = routes\n', '    this.routes = routes\n    this.fetchImpl = fetchImpl\n'],
    ['res = await fetch(url, {', 'res = await this.fetchImpl(url, {'],
  ],
  'desktop/logger.mjs': [
    // 日志和错误记录默认写到豆园的数据目录，这里改到连接器自己的目录
    ['bean-garden', 'qjin-canvas-connector'],
    ['`豆园启动 platform=', '`Q金画布连接器启动 platform='],
    ['豆园诊断：这是一条测试错误', '连接器诊断：这是一条测试错误'],
    ['`豆园-这条调用错误日志-${stamp}.txt`', '`Q金画布连接器-这条调用错误日志-${stamp}.txt`'],
    ['`豆园-错误日志-${stamp}.txt`', '`Q金画布连接器-错误日志-${stamp}.txt`'],
  ],
// 图片通道：豆园这两处写法没有实测过，按豆包公开前端脚本和真机结果改正。
  // 画布类型 10 才是文生图（豆园写的是 1，豆包会直接返回生成失败）。
  'gateway/direct/image-task.mjs': [
    ['画布类型 1 为图片生成', '画布类型 10 为文生图'],
    ['const operation = { canvas_type: 1, generate_type: 1,', 'const operation = { canvas_type: 10, generate_type: 1,'],
  ],
  // 图片地址（rc.doubao.com）会跳转到豆包的图片服务器，豆园遇到跳转就报错，这里逐跳跟随。
  'gateway/direct/image-worker.mjs': [
    [
      "async function download(url, target) {\n  const address = new URL(url);\n  if (address.protocol !== 'https:' || address.username || address.password) throw new Error(formatLocalCheck('image download', '图片地址不是 https 地址'));\n  if (!mediaHosts.some(suffix => address.hostname === suffix || address.hostname.endsWith('.' + suffix))) {\n    throw new Error(formatLocalCheck('image download', `图片地址的主机不在豆包素材范围内：${address.hostname}`));\n  }\n  const temporary = target + '.part';\n  const response = await fetch(address, { redirect: 'error', signal: activeSignal() });\n",
      "async function download(url, target) {\n  const temporary = target + '.part';\n  const response = await followImageRedirects(url);\n",
    ],
    [
      '\nasync function download(url, target) {\n',
      "\n// 图片地址会跳转到豆包的图片服务器，逐跳跟随；每一跳都必须是 https 且主机在豆包素材范围内。\n"
      + 'async function followImageRedirects(url) {\n'
      + '  let address = new URL(url);\n'
      + '  for (let hop = 0; hop < 4; hop++) {\n'
      + "    if (address.protocol !== 'https:' || address.username || address.password) throw new Error(formatLocalCheck('image download', '图片地址不是 https 地址'));\n"
      + "    if (!mediaHosts.some(suffix => address.hostname === suffix || address.hostname.endsWith('.' + suffix))) {\n"
      + '      throw new Error(formatLocalCheck(\'image download\', `图片地址的主机不在豆包素材范围内：${address.hostname}`));\n'
      + '    }\n'
      + '    let response;\n'
      + '    try {\n'
      + "      response = await fetch(address, { redirect: 'manual', signal: activeSignal() });\n"
      + '    } catch (error) {\n'
      + '      const cause = error?.cause?.code || error?.cause?.message || error?.message || String(error);\n'
      + "      throw new Error(formatLocalCheck('image download', `图片下载连接失败（主机 ${address.hostname}，${cause}）`, { method: 'GET' }));\n"
      + '    }\n'
      + '    if (response.status < 300 || response.status >= 400) return response;\n'
      + "    const location = response.headers.get('location');\n"
      + '    if (!location) throw new Error(formatLocalCheck(\'image download\', `图片地址跳转时没有给出新地址（HTTP ${response.status}）`, { method: \'GET\'}));\n'
      + '    address = new URL(location, address);\n'
      + '  }\n'
      + "  throw new Error(formatLocalCheck('image download', '图片地址跳转次数过多', { method: 'GET' }));\n"
      + '}\n'
      + '\nasync function download(url, target) {\n',
    ],
  ],
};

function read(rel) {
  const file = path.join(source, rel);
  if (!fs.existsSync(file)) throw new Error(`豆园源码里找不到 ${file}，请检查 BEAN_GARDEN_DIR`);
  return fs.readFileSync(file, 'utf8');
}
function write(rel, text) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const copied = [];
function applyPatches(rel, text) {
  for (const [from, to] of patches[rel] || []) {
    if (!text.includes(from)) {
      throw new Error(`${rel} 里找不到要替换的内容：${from.slice(0, 60)}…（豆园的写法变了，需要更新 scripts/sync-gateway.mjs）`);
    }
    text = text.split(from).join(to);
  }
  write(rel, text);
}
for (const rel of files) {
  applyPatches(rel, read(rel));
  copied.push(rel);
}
for (const dir of dirs) {
  const from = path.join(source, dir);
  if (!fs.existsSync(from)) throw new Error(`豆园源码里找不到目录 ${from}`);
  const walk = rel => {
    for (const entry of fs.readdirSync(path.join(source, rel), { withFileTypes: true })) {
      const next = path.join(rel, entry.name);
      if (entry.isDirectory()) walk(next);
      else {
        applyPatches(next, fs.readFileSync(path.join(source, next), 'utf8'));
        copied.push(next);
      }
    }
  };
  walk(dir);
}
console.log(`已从 ${source} 同步 ${copied.length} 个文件`);
