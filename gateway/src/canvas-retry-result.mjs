import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { collectImages, collectVideos } from './canvas-tasks.mjs'
import { directOutputFrameOk } from './direct-video.mjs'

const leaseFields = new Set(['taskId', 'status', 'submissionTrackingVersion', 'submissionState', 'canRelease', 'claimRequestId'])
const identityFields = ['tenantId', 'userId', 'targetDeviceId', 'canvasId', 'nodeId']
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const apiId = /^task_[a-z0-9]+$/
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'))

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]))
  }
  return value
}

async function fileDigest(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

function scope(task) {
  const fields = identityFields.map(k => task[k])
  if (fields.some(v => typeof v !== 'string' || !v.trim())) return null
  return digest(fields)
}

function requestKey(task, files) {
  const assets = [...collectVideos(task), ...collectImages(task)]
  if (assets.length !== files.length || task.audioReferenceUrls?.length ||
      task.referenceAssets?.some(asset => !['image', 'video'].includes(asset.type))) {
    throw Error('不能核对这次请求的全部参考素材')
  }
  // URLs can be re-signed for every lease. Match the actual downloaded bytes in
  // order while retaining per-reference roles, duplicates and all other options.
  const fileIndex = new Map(assets.map((asset, i) => [asset.url, i]))
  const contents = (url) => {
    if (!fileIndex.has(url)) throw Error('参考素材缺少已下载的文件')
    return files[fileIndex.get(url)]
  }
  const request = Object.fromEntries(Object.entries(task).filter(([k]) => !leaseFields.has(k)))
  if (request.referenceAssets) request.referenceAssets = request.referenceAssets.map(a => ({ ...a, url: contents(a.url) }))
  for (const k of ['videoReferenceUrls', 'referenceImages']) {
    if (request[k]) request[k] = request[k].map(contents)
  }
  if (request.referenceImageUrl) request.referenceImageUrl = contents(request.referenceImageUrl)
  return digest(canonical(request))
}

async function existing(file) {
  try { return await readJson(file) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

// Publish a complete immutable record in a single operation across processes.
// Replaying an interrupted registration/claim compares the existing record.
async function publish(file, data) {
  const dir = path.dirname(file)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = path.join(dir, '.' + randomUUID())
  await fs.writeFile(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' })
  try {
    await fs.link(tmp, file)
    return data
  } catch (error) {
    if (error.code === 'EEXIST') return readJson(file)
    throw error
  } finally {
    await fs.unlink(tmp)
  }
}

async function taskInputs(dir, count) {
  if (!count) return []
  const files = await fs.readdir(dir)
  return Array.from({ length: count }, (_, i) => {
    const matches = files.filter(name => name.startsWith((i + 1) + '-'))
    if (matches.length !== 1) throw Error('原画布任务缺少可确认的参考文件')
    return path.join(dir, matches[0])
  })
}

function verifyMedia(file, task, binary) {
  const probe = JSON.parse(execFileSync(binary, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file], { encoding: 'utf8', timeout: 30000 }))
  const video = probe.streams?.find(s => s.codec_type === 'video')
  const [w, h] = String(task.ratio).split(':').map(Number)
  const seconds = Number(probe.format?.duration)
  if (!video || !Number.isFinite(seconds) || !(w > 0 && h > 0) || !(Number(task.duration) > 0) ||
      Math.abs(seconds - Number(task.duration)) > 1 ||
      (task.resolution === '720p' && Math.abs(video.width / video.height - w / h) > 0.02) ||
      !['480p', '720p'].includes(task.resolution) ||
      !directOutputFrameOk(video.width, video.height, task.ratio, task.resolution)) {
    throw Error('API 成片规格与原画布节点不符')
  }
}

export async function registerCanvasRetryResult(dataDir, { failedRecordId, apiTaskId, confirmSameRequest = false, dryRun = false, ffprobeBinary = 'ffprobe' }) {
  if (!uuid.test(failedRecordId) || !apiId.test(apiTaskId)) throw Error('任务标识格式错误')
  const failed = await readJson(path.join(dataDir, 'direct-video', failedRecordId, 'task.json'))
  const task = failed.canvasTask
  if (failed.id !== failedRecordId || failed.status !== 'failed' || !task || !uuid.test(task.taskId) || !scope(task) || task.skillId) {
    throw Error('必须选择具备完整归属记录的失败普通画布视频')
  }
  const apiDir = path.join(dataDir, 'outputs', apiTaskId)
  const api = await readJson(path.join(apiDir, 'task.json'))
  if (api.id !== apiTaskId || api.status !== 'done' || api.via !== 'direct-api' ||
      !api.official_task_id || api.model !== task.model || failed.model !== task.model ||
      api.files?.length !== 1 || !Array.isArray(api.inputs)) {
    throw Error('本机 API 任务缺少已完成的同模型豆包直连成片')
  }
  const output = api.files[0]
  const video = await fs.realpath(output.path)
  if (path.dirname(video) !== await fs.realpath(apiDir) || output.type !== 'video' ||
      output.source !== 'direct-api' || path.extname(video).toLowerCase() !== '.mp4') {
    throw Error('API 成片不在该任务的本机产出目录')
  }

  const sourceInputs = await taskInputs(path.join(dataDir, 'canvas-worker', 'work', task.taskId, 'inputs'),
    collectVideos(task).length + collectImages(task).length)
  const original = await Promise.all(sourceInputs.map(fileDigest))
  const apiInputs = await Promise.all(api.inputs.map(fileDigest))
  if (digest(original) !== digest(apiInputs)) throw Error('API 任务的参考素材与原画布任务不一致')
  verifyMedia(video, task, ffprobeBinary)
  // 1.0.23 HTTP task journals store input files and model but omit prompt/seed
  // and generation flags. Only an explicit operator-selected pair is eligible.
  if (!confirmSameRequest) throw Error('API 历史记录缺少提示词和生成开关，需显式确认所选任务使用相同请求')
  const key = requestKey(task, original)
  const entry = { apiTaskId, failedRecordId, originalTaskId: task.taskId, scope: scope(task), key, file: path.basename(video), sha256: await fileDigest(video) }
  if (dryRun) return entry
  const root = path.join(dataDir, 'canvas-retry-results')
  const apiReservation = await publish(path.join(root, 'outputs', apiTaskId + '.json'), entry)
  if (digest(apiReservation) !== digest(entry)) throw Error('该 API 成片已经分配给其他请求')
  // Index by request and by API output. Each index is immutable and interrupted
  // registrations can resume without overwriting an existing mapping.
  const binding = await publish(path.join(root, 'requests', entry.scope, key, apiTaskId + '.json'), entry)
  if (digest(binding) !== digest(entry)) throw Error('成片登记索引不一致')
  return entry
}

export async function claimCanvasRetryResult(dataDir, task, files) {
  const owner = scope(task)
  if (!owner || !uuid.test(task.taskId) || task.skillId || task.directVideoRecordId) return null
  const root = path.join(dataDir, 'canvas-retry-results')
  const dir = path.join(root, 'requests', owner)
  try { await fs.access(dir) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  if (task.audioReferenceUrls?.length || task.referenceAssets?.some(a => !['image', 'video'].includes(a.type))) return null
  const key = requestKey(task, await Promise.all(files.map(fileDigest)))
  const matches = path.join(dir, key)
  let names
  try { names = await fs.readdir(matches) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  const pickPath = path.join(root, 'claims', task.taskId + '.json')
  const picked = await existing(pickPath)
  const available = []
  for (const name of names.filter(n => /^task_[a-z0-9]+\.json$/.test(n))) {
    const binding = await readJson(path.join(matches, name))
    if (binding.scope !== owner || binding.key !== key || name !== binding.apiTaskId + '.json' ||
        typeof binding.file !== 'string' || path.basename(binding.file) !== binding.file) throw Error('成片登记损坏')
    if (binding.originalTaskId === task.taskId || (picked && picked.apiTaskId !== binding.apiTaskId)) continue
    const lease = await existing(path.join(root, 'leases', name))
    if (!lease || lease.taskId === task.taskId) available.push(binding)
  }
  if (!available.length) return null
  if (available.length > 1) throw Error('该节点有多个待回填的同参数成片，无法确定对应关系')
  const [binding] = available
  const file = path.join(dataDir, 'outputs', binding.apiTaskId, binding.file)
  if (await fileDigest(file) !== binding.sha256) throw Error('登记后的 API 成片发生变化')
  const selection = picked || await publish(pickPath, { apiTaskId: binding.apiTaskId })
  if (selection.apiTaskId !== binding.apiTaskId) throw Error('本次画布任务已绑定其他成片')
  const leasePath = path.join(root, 'leases', binding.apiTaskId + '.json')
  const winner = await publish(leasePath, { taskId: task.taskId })
  return winner.taskId === task.taskId ? file : null
}
