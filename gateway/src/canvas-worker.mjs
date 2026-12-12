import { claimCanvasRetryResult } from "./canvas-retry-result.mjs"
import {listDirectSkills} from './direct-skill.mjs';
import {pendingDirectVideos,markDirectDelivered} from './direct-video.mjs';
import {logPendingRecoveryScan} from './pending-recovery-log.mjs';
import {setShutdownReason} from './shutdown-state.mjs';
// 豆园画布执行器：从豆包工作同步技能、领取画布任务、在已装技能的豆包工作里执行，并把成片回传画布。
// 与 Magpie Canvas Worker 使用同一套设备凭据时不能同时接单。
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { downloadAll } from "./files.mjs"
import { listUserSkills } from "./skills.mjs"
import { CanvasAPI, CanvasApiError, BINDING_CODES } from "./canvas-api.mjs"
import { DEFAULT_CANVAS_BASE_URL, PairError, listPairedBindings, readPairedBinding } from "./canvas-pairing.mjs"
import {
  buildRegularPrompt,
  buildSkillPrompt,
  collectImages,
  collectVideos,
  isSkillTask,
  pickResultVideo,
  skillIdOf,
  workerDir,
} from "./canvas-tasks.mjs"
import { executeImageTask, isImageTask } from "./canvas-image.mjs"
import { executeTextTask, isTextTask, textModelsOf } from "./canvas-text.mjs"

export { DEFAULT_CANVAS_BASE_URL }
const MAGPIE_STATE = path.join(os.homedir(), "Library/Application Support/Magpie Canvas Worker/canvas-magpie-state")
const APP_VERSION = readVersion()

function readVersion() {
  try {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../package.json")
    return JSON.parse(fs.readFileSync(file, "utf8")).version || "1.0.6"
  } catch {
    return "1.0.6"
  }
}

export function findMagpieWorkerPid() {
  try {
    const out = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" })
    for (const line of out.split("\n")) {
      if (!line.includes("canvas-magpie-worker.mjs") || !line.includes("--run")) continue
      const pid = Number(line.trim().split(/\s+/, 1)[0])
      if (pid && pid !== process.pid) return pid
    }
  } catch {}
  return 0
}

export function canvasWorkerPaths(dataDir) {
  const dir = workerDir(dataDir)
  return {
    dir,
    tokenFile: path.join(dir, "worker.token"),
    identityFile: path.join(dir, "identity.json"),
    journalFile: path.join(dir, "journal.json"),
    workDir: path.join(dir, "work"),
  }
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return fallback
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + ".tmp"
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

function loadDelivery(taskDir) {
  let contents
  try {
    contents = fs.readFileSync(path.join(taskDir, "delivery.json"), "utf8")
  } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
  const record = JSON.parse(contents)
  if (record?.taskId !== path.basename(taskDir) ||
      !["save", "upload", "result", "delivered", "closed"].includes(record.stage) ||
      !record.file || path.basename(record.file) !== record.file ||
      (record.stage === "save" && (typeof record.source !== "string" || !path.isAbsolute(record.source))) ||
      (record.stage === "result" && !record.videoUrl)) {
    throw new Error("本地画布回传记录无效")
  }
  return record
}

export function importMagpieCredentials(dataDir, log = () => {}) {
  const dest = canvasWorkerPaths(dataDir)
  if (fs.existsSync(dest.tokenFile) && fs.existsSync(dest.identityFile)) return dest
  const tokenSrc = path.join(MAGPIE_STATE, "worker.token")
  const identitySrc = path.join(MAGPIE_STATE, "identity.json")
  if (!fs.existsSync(tokenSrc) || !fs.existsSync(identitySrc)) return null
  fs.mkdirSync(dest.dir, { recursive: true, mode: 0o700 })
  const token = fs.readFileSync(tokenSrc, "utf8").trim()
  const identity = readJson(identitySrc)
  if (!token || /\s/.test(token) || !identity?.workerId || !identity?.deviceId) {
    throw new Error("Magpie 画布设备凭据无效，无法导入")
  }
  fs.writeFileSync(dest.tokenFile, token, { mode: 0o600 })
  writeJson(dest.identityFile, { workerId: identity.workerId, deviceId: identity.deviceId, importedFrom: "magpie-canvas-worker" })
  log("已导入本机已有的画布设备凭据，避免重新配对")
  return dest
}

function bindingCredentials(dataDir, binding) {
  const paths = canvasWorkerPaths(dataDir)
  return { ...paths, ...binding, workDir: path.join(paths.dir, "accounts", binding.ownerScope, "work") }
}

export function loadCredentials(dataDir, log = () => {}) {
  let paths = canvasWorkerPaths(dataDir)
  const paired = readPairedBinding(dataDir)
  if (paired) return bindingCredentials(dataDir, paired)
  if (!fs.existsSync(paths.tokenFile) || !fs.existsSync(paths.identityFile)) {
    const imported = importMagpieCredentials(dataDir, log)
    if (!imported) return null
    paths = imported
  }
  const token = fs.readFileSync(paths.tokenFile, "utf8").trim()
  const identity = readJson(paths.identityFile)
  if (!token || /\s/.test(token) || !identity?.workerId || !identity?.deviceId) {
    throw new Error("画布设备凭据无效")
  }
  const info = fs.statSync(paths.tokenFile)
  if (info.mode & 0o077) fs.chmodSync(paths.tokenFile, 0o600)
  return { ...paths, token, workerId: identity.workerId, deviceId: identity.deviceId }
}

export function describeWorker({ pool, running, currentTaskId, taskStates } = {}) {
  const login = pool?.signedIn ? "logged-in" : "unknown"
  const ids = taskStates ? [...taskStates.keys()] : currentTaskId ? [currentTaskId] : []
  return {
    appVersion: APP_VERSION,
    deviceName: "Q金画布连接器",
    platform: process.platform,
    arch: process.arch,
    login,
    status: running ? "running" : "paused",
    acceptingTasks: !!running,
    // Protocol requires a positive integer; local direct execution has no concurrency cap.
    maxConcurrent: pool?.generateVideo ? 2147483647 : 1,
    textModels: textModelsOf(pool),
    activeTaskCount: ids.length,
    currentTaskId: ids[0] ?? null,
    currentTaskIds: ids,
  }
}

export async function saveResultVideos(result, destDir, log = () => {}) {
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 })
  const files = result?.files || []
  await downloadAll(files, destDir, log)
  result.files = files
  const video = pickResultVideo(files)
  if (!video) {
    const kinds = files.map((file) => `${file.type || "?"}: ${file.error || "无可校验的本地视频"}`).join("；")
    throw new Error("执行器未取得可校验的成片视频（图片、参考素材或分镜文案不算成片）" + (kinds ? "（" + kinds.slice(0, 500) + "）" : ""))
  }
  return video
}


export async function downloadTaskAssets(task, destDir, log = () => {}, options = {}) {
  const assets = [...collectVideos(task), ...collectImages(task)]
  if (!assets.length) return []
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 })
  const files = assets.map((asset, index) => ({
    // 素材地址是画布内的相对路径时，按这个画布的地址补全
    url: options.baseUrl && !/^[a-z][a-z0-9+.-]*:/i.test(asset.url) ? new URL(asset.url, options.baseUrl).href : asset.url,
    type: asset.type,
    name: `${index + 1}-${asset.type}`,
  }))
  await downloadAll(files, destDir, log, options)
  const ready = files.filter((file) => file.path && fs.existsSync(file.path))
  if (ready.length !== files.length) {
    const failed = files.filter((file) => !file.path).map((file) => file.error || file.url).join("；")
    throw new Error("无法下载画布参考素材：" + failed)
  }
  return ready.map((file) => file.path)
}

async function withRetry(fn, { attempts = 4, delayMs = 1500, log, label } = {}) {
  let last
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn()
    } catch (error) {
      last = error
      if (error instanceof CanvasApiError && BINDING_CODES.has(error.code)) throw error
      if (i < attempts - 1) {
        log?.(`${label || "请求"}失败，将重试：${error.message}`)
        await new Promise((resolve) => setTimeout(resolve, delayMs * (i + 1)))
      }
    }
  }
  throw last
}

export class CanvasWorker {
  constructor({ pool, cfg, log = console.log, logError = console.error, onRecord = () => {}, binding = null, primary = false, fetchFor = null } = {}) {
    this.onRecord = onRecord
    this.pool = pool
    this.cfg = cfg
    this.log = (message) => log(message)
    this.logError = (message, error) => (logError ? logError(message, error) : log(message))
    // fetchFor：按画布地址取一个带登录的请求函数；没有时（不需要登录的画布）照旧用普通请求
    this.fetchFor = fetchFor
    // binding：这个执行器负责的画布；primary：负责最近配对的那个画布
    this.binding = binding
    this.primary = primary
    this.stopped = false
    this.running = false
    this.currentTaskId = null
    this.taskStates = new Map()
    this.inflight = new Set()
    this.deliveryTimers = new Map()
    this.unsavedDeliveries = new Map()
    this.api = null
    this.timer = null
    this.heartbeatTimer = null
    this.loop = null
  }

  baseUrl() {
    return this.creds?.baseUrl || this.cfg?.canvasBaseUrl || this.cfg?.canvasWorker?.baseUrl || DEFAULT_CANVAS_BASE_URL
  }

  async start() {
    if (this.running) return
    const creds = this.binding
      ? bindingCredentials(this.cfg.dataDir, this.binding)
      : loadCredentials(this.cfg.dataDir, this.log)
    if (!creds) {
      this.log("画布执行器未配对：没有设备凭据，也没有可导入的 Magpie 绑定。请先在画布完成一键配对。")
      if (this.cfg?.dataDir) logPendingRecoveryScan(this.cfg.dataDir, this.log, { unpaired: true, canvasWorkerReady: false })
      return
    }
    this.creds = creds
    this.api = new CanvasAPI({
      baseUrl: this.baseUrl(),
      fetchImpl: this.fetchFor?.(this.baseUrl()),
      token: creds.token,
      workerId: creds.workerId,
      deviceId: creds.deviceId,
    })
    await withRetry(() => this.api.connect(describeWorker(this), this.signal), { log: this.log, label: "连接画布" })
    if (this.stopped) return
    if (!this.api.capabilities.claimReplayV1) {
      this.log("画布未确认支持安全重放领取请求，仍将继续同步技能；接单可能不稳定")
    }
    const synced = await this.syncSkills()
    if (this.stopped) return
    if (creds.ownerScope) {
      await this.api.deviceHeartbeat(describeWorker({ pool: this.pool, running: true }))
      if (this.stopped) return
    }
    this.log(`画布设备已认证，已同步 ${synced} 个豆包技能`)
    this.running = true
    this.stopped = false
    this.startHeartbeat()
    // 恢复记录的启动扫描只做一次：同时连接多个画布时由主执行器负责
    if (this.cfg?.dataDir && this.primary) logPendingRecoveryScan(this.cfg.dataDir, this.log, { canvasWorkerReady: true })
    this.loop = (async () => {
      if (fs.existsSync(this.creds.workDir)) {
        for (const entry of fs.readdirSync(this.creds.workDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          try {
            const delivery = loadDelivery(path.join(this.creds.workDir, entry.name))
            if (delivery && ["save", "upload", "result"].includes(delivery.stage)) this.dispatch({ taskId: delivery.taskId, model: delivery.model, deliveryOnly: true })
          } catch (error) {
            this.logError(`画布任务 ${entry.name} 的回传记录无法读取`, error)
          }
        }
      }
      for (const task of pendingDirectVideos(this.cfg.dataDir)) {
        if (this.stopped) return
        if (task.canvasOwnerScope !== this.creds.ownerScope) continue
        this.log(`恢复查询原任务 ${task.taskId}，不重新生成`)
        this.dispatch(task)
      }
      await this.runLoop()
    })()
  }

  async syncSkills() {
    const skills = this.pool?.generateVideo ? listDirectSkills() : listUserSkills(this.cfg.dataDir)
    const synced = await this.api.syncSkills(skills)
    const names = skills.map((skill) => skill.externalId)
    this.log(`技能清单：${names.join("、") || "（空）"}`)
    return synced
  }

  canClaim() {
    if (!this.running || this.stopped || this.pairingPaused || (!this.pool?.generateVideo && this.currentTaskId)) return false
    const magpie = findMagpieWorkerPid()
    if (magpie) {
      if (!this._warnedMagpie) {
        this.log(`检测到 Magpie 画布执行器（pid ${magpie}）正在运行，连接器暂不接单以免抢任务。请先退出该执行器。`)
        this._warnedMagpie = true
      }
      return false
    }
    this._warnedMagpie = false
    return true
  }

  startHeartbeat() {
    clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = setInterval(() => {
      this.api.deviceHeartbeat(describeWorker(this)).catch((error) => {
        this.log("画布设备心跳失败：" + error.message)
      })
    }, 15000)
    this.heartbeatTimer.unref?.()
  }

  async runLoop() {
    while (!this.stopped) {
      try {
        if (this.canClaim() && await this.tick()) continue
      } catch (error) {
        this.logError("画布执行器领取或执行失败", error)
        if (error instanceof CanvasApiError && BINDING_CODES.has(error.code)) {
          this.log("设备绑定失效，已暂停接单")
          this.running = false
          break
        }
      }
      await new Promise((resolve) => {
        this.wake = resolve
        this.timer = setTimeout(() => { this.wake = null; resolve() }, 5000)
      })
    }
  }

  async tick() {
    const requestId = randomUUID()
    const controller = new AbortController()
    this.claimController = controller
    let task
    try { task = await this.api.claim(controller.signal, requestId) }
    finally { if (this.claimController === controller) this.claimController = null }
    if (!task) return false
    if (this.stopped || this.pairingPaused) {
      this.log(`停止期间领取的任务 ${task.taskId} 未提交生成，保留画布租约恢复`)
      return false
    }
    return this.dispatch(task)
  }

  dispatch(task) {
    if (this.taskStates.has(task.taskId)) return false
    const pending = this.execute(task).catch(error => this.logError("画布任务执行异常", error))
    this.inflight.add(pending)
    pending.finally(() => this.inflight.delete(pending))
    return true
  }

  retryDelivery(task) {
    if (!this.running || this.stopped || this.deliveryTimers.has(task.taskId)) return
    const timer = setTimeout(() => {
      this.deliveryTimers.delete(task.taskId)
      if (this.running && !this.stopped && !this.pairingPaused) this.dispatch({ taskId: task.taskId, model: task.model, deliveryOnly: true })
    }, 30000)
    timer.unref?.()
    this.deliveryTimers.set(task.taskId, timer)
  }

  async execute(task) {
    if (this.taskStates.has(task.taskId)) return
    if (isTextTask(task) || this.unsavedDeliveries.get(task.taskId)?.kind === "text") return executeTextTask(this, task)
    if (isImageTask(task) || isImageTask(task, path.join(this.creds?.workDir || "", task.taskId)) ||
        this.unsavedDeliveries.get(task.taskId)?.kind === "image") return executeImageTask(this, task)
    const state = { phase: "处理中", progress: 0, startedAt: Date.now() }
    this.taskStates.set(task.taskId, state)
    this.currentTaskId = this.taskStates.keys().next().value ?? null
    const started=Date.now(),recordId="canvas_"+task.taskId
    const record=status=>this.onRecord({id:recordId,startedAt:started,time:new Date(started).toLocaleTimeString("zh-CN"),model:task.model,from:"画布视频",duration:((Date.now()-started)/1000).toFixed(1)+"s",status})
    record("处理中")
    const taskDir = path.join(this.creds.workDir, task.taskId)
    const lease = setInterval(() => {
      const generation = [...(this.pool?.activeTasks?.values() || [])].find(value => value.taskId === task.taskId)
      const phase = generation ? `豆包端生成中，已等待 ${Math.floor((Date.now()-generation.startedAt)/60000)} 分钟` : state.phase
      this.api.heartbeat(task.taskId, undefined, { phase, progress: state.progress || 20 }).catch(() => {})
    }, 15000)
    lease.unref?.()
    let delivery
    let checkingDelivery = true
    const journal = path.join(taskDir, "delivery.json")
    try {
      delivery = this.unsavedDeliveries.get(task.taskId) || loadDelivery(taskDir)
      if (!delivery && task.deliveryOnly) throw new Error("找不到原任务的回传记录")
      checkingDelivery = false
      if (this.unsavedDeliveries.has(task.taskId)) {
        writeJson(journal, delivery)
        this.unsavedDeliveries.delete(task.taskId)
      }
      if (delivery?.stage === "closed" || delivery?.stage === "delivered") {
        if (delivery.stage === "delivered") markDirectDelivered(this.cfg.dataDir, task.taskId)
        record(delivery.stage === "delivered" ? "完成" : "已停止回传")
        return
      }
      if (!delivery) {
        state.phase = "下载素材"
        state.progress = 10
        this.log(`领取画布任务 ${task.taskId}（${isSkillTask(task) ? "技能 " + skillIdOf(task) : "普通视频"}，${task.model}，${task.ratio}，${task.duration}s）`)
        const files = task.directVideoRecordId ? [] : await downloadTaskAssets(task, path.join(taskDir, "inputs"), (message) => this.log(message), { fetchFor: this.fetchFor, baseUrl: this.baseUrl() })
        if (!task.directVideoRecordId && this.api.capabilities.workerReconcileV1 === true) {
          await this.api.heartbeat(task.taskId, undefined, { submissionState: "submitted", submissionTrackingVersion: 1 })
        }
        state.phase = isSkillTask(task) ? "执行技能" : "提交生成"
        state.progress = 30
        const existingVideo = await claimCanvasRetryResult(this.cfg.dataDir, task, files)
        if (existingVideo) this.log(`已匹配本机 API 成片，开始回传至画布节点 ${task.nodeId}`)
        const result = existingVideo
          ? { files: [{ type: "video", source: "direct-api", path: existingVideo }] }
          : await this.runInDoubao(task, files)
        const localVideo = pickResultVideo(result?.files)
        if (localVideo) {
          // Checkpoint the verified source before the first copy. Direct jobs also keep their original MP4.
          delivery = { taskId: task.taskId, model: task.model, stage: "save", source: path.resolve(localVideo), file: path.basename(localVideo) }
        } else {
          const video = await saveResultVideos(result, path.join(taskDir, "outputs"), (message) => this.log(message))
          delivery = { taskId: task.taskId, model: task.model, file: path.basename(video), stage: "upload" }
        }
        writeJson(journal, delivery)
      }
      state.phase = "回传画布"
      state.progress = 90
      if (delivery.stage === "save") {
        const outputDir = path.join(taskDir, "outputs")
        fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 })
        const output = path.join(outputDir, delivery.file)
        if (path.resolve(output) !== delivery.source) {
          fs.copyFileSync(delivery.source, output + ".part")
          fs.renameSync(output + ".part", output)
        }
        if (!pickResultVideo([{ path: output }])) throw new Error("本地成片副本暂时无法校验")
        delivery.stage = "upload"
        delete delivery.source
        writeJson(journal, delivery)
      }
      if (delivery.stage === "upload") {
        const video = path.join(taskDir, "outputs", delivery.file)
        delivery.videoUrl = await this.api.upload(task.taskId, video)
        delivery.stage = "result"
        writeJson(journal, delivery)
      }
      // The result endpoint accepts an identical success again if its acknowledgement was lost.
      await this.api.result(task.taskId, { status: "succeeded", videoUrl: delivery.videoUrl })
      delivery.stage = "delivered"
      writeJson(journal, delivery)
      record("完成")
      markDirectDelivered(this.cfg.dataDir, task.taskId)
      this.log(`画布任务 ${task.taskId} 已回传成片`)
    } catch (error) {
      if (checkingDelivery || delivery) {
        if (delivery && ["INVALID_TASK_STATUS", "TASK_NOT_FOUND", "WORKER_MISMATCH", "DEVICE_MISMATCH"].includes(error.code)) {
          delivery.stage = "closed"
          record("已停止回传")
        } else {
          record("待回传")
          if (delivery && error.code === "UNTRUSTED_VIDEO_URL") {
            delivery.stage = "upload"
            delete delivery.videoUrl
          }
        }
        if (delivery) {
          try {
            writeJson(journal, delivery)
            this.unsavedDeliveries.delete(task.taskId)
          } catch (storageError) {
            this.unsavedDeliveries.set(task.taskId, delivery)
            this.logError(`画布任务 ${task.taskId} 的回传记录暂时无法保存`, storageError)
          }
          if (this.unsavedDeliveries.has(task.taskId) || !["closed", "delivered"].includes(delivery.stage)) this.retryDelivery(task)
        }
        this.logError(`画布任务 ${task.taskId} 回传未确认`, error)
        return
      }
      if (error.code === "VIDEO_RESULT_PENDING") {
        record("待核对")
        this.log(`画布任务 ${task.taskId} 尚未确认结束，保留原任务恢复记录，不报告生成失败`)
        return
      }
      record("失败")
      this.logError(`画布任务 ${task.taskId} 失败`, error)
      try {
        await this.api.result(task.taskId, {
          status: "failed",
          errorCode: "DOUBAO_GENERATION_FAILED",
          errorMessage: String(error.message || error).slice(0, 500),
        })
      } catch (reportError) {
        this.log("回传失败状态也没有成功：" + reportError.message)
      }
    } finally {
      clearInterval(lease)
      this.taskStates.delete(task.taskId)
      this.currentTaskId = this.taskStates.keys().next().value ?? null
    }
  }

  async runInDoubao(task, files) {
    if (this.pool?.generateVideo) {
      this.log(`通过视频接口直接生成 ${task.model} / ${task.ratio} / ${task.duration}s，不启动 Agent`)
      return this.pool.generateVideo(this.creds?.ownerScope ? { ...task, canvasOwnerScope: this.creds.ownerScope } : task, files)
    }
    if (!this.pool?.ask) throw new Error("豆包工作窗口池还没就绪")
    const skill = isSkillTask(task)
    const prompt = skill
      ? buildSkillPrompt({
          skillId: skillIdOf(task),
          skillName: skillIdOf(task) === "viral-video-oneclick" ? "一键复刻爆款视频" : skillIdOf(task),
          model: task.model,
          ratio: task.ratio,
          duration: task.duration,
          resolution: task.resolution,
          dialogueText: task.dialogueText,
        })
      : buildRegularPrompt(task)
    this.log(skill
      ? `在豆包工作中触发技能 ${skillIdOf(task)}，覆盖参数 ${task.model} / ${task.ratio} / ${task.duration}s`
      : `在豆包工作中生成普通视频，参数 ${task.model} / ${task.ratio} / ${task.duration}s`)
    return this.pool.ask(prompt, {
      model: "auto",
      mode: "cloud",
      files,
      idleMs: skill ? 20 * 60 * 1000 : 10 * 60 * 1000,
      totalMs: skill ? 45 * 60 * 1000 : 20 * 60 * 1000,
      label: skill ? `技能 ${skillIdOf(task)}` : "画布视频",
    })
  }

  async runLocalSkill({ video, image, model, ratio, duration, resolution, skillId = "viral-video-oneclick" } = {}) {
    if (!this.pool?.ask) throw new Error("豆包工作窗口池还没就绪")
    const files = [video, image].filter(Boolean)
    if (files.length < 2) throw new Error("本地技能验证需要参考视频和商品图")
    const prompt = buildSkillPrompt({ skillId, skillName: "一键复刻爆款视频", model, ratio, duration, resolution })
    this.log(`本地验证技能 ${skillId}，覆盖参数 ${model} / ${ratio} / ${duration}s`)
    const result = await this.pool.ask(prompt, {
      model: "auto",
      mode: "cloud",
      files,
      idleMs: 20 * 60 * 1000,
      totalMs: 45 * 60 * 1000,
      label: `本地技能 ${skillId}`,
    })
    const dest = path.join(this.cfg?.dataDir || os.tmpdir(), "outputs", "skill-local", String(Date.now()))
    const videoPath = await saveResultVideos(result, dest, (message) => this.log(message))
    return { ...result, videoPath }
  }

  async stop() {
    this.stopped = true
    this.running = false
    for (const timer of this.deliveryTimers.values()) clearTimeout(timer)
    this.deliveryTimers.clear()
    this.claimController?.abort()
    clearInterval(this.heartbeatTimer)
    clearTimeout(this.timer)
    this.heartbeatTimer = null
    this.timer = null
    this.wake?.()
    this.wake = null
    if (this.currentTaskId && this.pool?.generateVideo) {
      setShutdownReason('canvas-worker-stop')
      this.pool.close?.()
    }
    if (this.loop) await this.loop.catch(() => {})
    await Promise.allSettled([...this.inflight])
  }
}

let singleton = null
const secondary = new Map()

function activeWorkers() {
  return [singleton, ...secondary.values()].filter(Boolean)
}

export async function startCanvasWorker(options) {
  if (singleton) return singleton.startPromise
  const worker = new CanvasWorker({ ...options, primary: true })
  singleton = worker
  worker.starting = true
  worker.startPromise = worker.start().then(() => worker).catch(error => {
    if (singleton === worker) singleton = null
    throw error
  }).finally(() => { worker.starting = false })
  // 本机可以同时连接多个画布（例如金宝画布和 Q金画布）：主执行器负责最近配对的画布，
  // 其余画布各有一个执行器，只领取和回传自己画布的任务。
  for (const binding of listPairedBindings(options.cfg.dataDir, options.log).slice(1)) {
    if (secondary.has(binding.ownerScope)) continue
    const extra = new CanvasWorker({ ...options, binding })
    extra.starting = true
    secondary.set(binding.ownerScope, extra)
    extra.startPromise = extra.start().then(() => extra).catch(error => {
      if (secondary.get(binding.ownerScope) === extra) secondary.delete(binding.ownerScope)
      extra.logError("画布执行器上线失败", error)
    }).finally(() => { extra.starting = false })
  }
  return worker.startPromise
}

export async function pauseCanvasWorkerForPairing() {
  // A worker that is still connecting has not taken any task yet. Let it finish starting
  // instead of reporting it as busy, then judge the real in-flight work below.
  for (let worker = singleton; worker?.starting; worker = singleton) await worker.startPromise.catch(() => {})
  for (const worker of secondary.values()) {
    if (worker.starting) await worker.startPromise.catch(() => {})
  }
  const workers = activeWorkers()
  if (workers.some(worker => worker.inflight.size || worker.taskStates.size ||
      worker.deliveryTimers.size || worker.unsavedDeliveries.size)) throw new PairError('WORKER_BUSY')
  for (const worker of workers) {
    worker.pairingPaused = true
    worker.claimController?.abort()
  }
  return () => { for (const worker of workers) worker.pairingPaused = false }
}

export async function stopCanvasWorker() {
  const workers = activeWorkers()
  singleton = null
  secondary.clear()
  for (const worker of workers) await worker.stop()
}

async function main() {
  const mode = process.argv[2]
  if (!["--sync", "--run", "--local-skill"].includes(mode)) {
    throw new Error("用法：node canvas-worker.mjs --sync | --run | --local-skill")
  }
  const { load, findApp } = await import("./config.mjs")
  const { Pool } = await import("./pool.mjs")
  const cfg = load()
  const found = findApp(cfg)
  if (!found.binary) throw new Error("未找到豆包工作")
  const log = (message) => console.log(message)
  if (mode === "--sync") {
    const worker = new CanvasWorker({ cfg, log, logError: (message, error) => console.error(message, error?.message || error) })
    const creds = loadCredentials(cfg.dataDir, log)
    if (!creds) throw new Error("没有画布设备凭据")
    worker.creds = creds
    worker.api = new CanvasAPI({
      baseUrl: worker.baseUrl(),
      token: creds.token,
      workerId: creds.workerId,
      deviceId: creds.deviceId,
    })
    await worker.api.connect(describeWorker(worker))
    const synced = await worker.syncSkills()
    console.log("synced", synced)
    return
  }
  const pool = new Pool({ cfg, ...found, log })
  await pool.app.start({ timeout: 60000 })
  log("正在接管已启动的豆包工作")
  await pool.start()
  const worker = new CanvasWorker({ pool, cfg, log, logError: (message, error) => console.error(message, error?.message || error) })
  if (mode === "--local-skill") {
    const args = Object.fromEntries(process.argv.slice(3).map((item) => {
      const match = /^--([^=]+)=(.*)$/.exec(item)
      return match ? [match[1], match[2]] : [item.replace(/^--/, ""), true]
    }))
    const result = await worker.runLocalSkill({
      video: args.video,
      image: args.image,
      model: args.model || "seedance-2.5",
      ratio: args.ratio || "9:16",
      duration: Number(args.duration || 5),
      resolution: args.resolution || "720p",
      skillId: args.skill || "viral-video-oneclick",
    })
    console.log("local-skill-video", result.videoPath)
    pool.close?.()
    return
  }
  await worker.start()
  const stop = () => { worker.stop().finally(() => pool.close?.()) }
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
