// Q金画布连接器专有：画布图片任务的执行。豆园的画布执行器只处理视频，
// 这里按同一套流程补上图片：下载参考图 → 在豆包工作里生成图片 → 上传 → 回传给画布节点。
// 回传记录（delivery.json）与视频任务用同一种格式，另带 kind: "image"。
import fs from "node:fs"
import path from "node:path"
import { collectImages } from "./canvas-tasks.mjs"
import { downloadAll, extFromMagic } from "./files.mjs"

const IMAGE_TASK_TYPES = new Set(["freezone_image_gen"])
const FINISHED_STAGES = new Set(["delivered", "closed"])
const STOP_CODES = new Set(["INVALID_TASK_STATUS", "TASK_NOT_FOUND", "WORKER_MISMATCH", "DEVICE_MISMATCH"])
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".webp"])

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + ".tmp"
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

function imageExtension(file) {
  if (file?.error || !file?.path || !fs.existsSync(file.path)) return null
  try {
    const fd = fs.openSync(file.path, "r")
    const buf = Buffer.alloc(32)
    const n = fs.readSync(fd, buf, 0, 32, 0)
    fs.closeSync(fd)
    const ext = extFromMagic(buf.subarray(0, n))
    return IMAGE_EXTENSIONS.has(ext) ? ext : null
  } catch {
    return null
  }
}

/** 下载画布节点引用的图片，返回本地文件路径；任何一张下载失败都算失败 */
async function downloadReferences(task, destDir, log, worker) {
  const images = collectImages(task)
  if (!images.length) return []
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 })
  // 素材地址是画布内的相对路径时，按这个画布的地址补全；画布上的素材要用带登录的请求才能下载
  const files = images.map((asset, index) => ({
    url: /^[a-z][a-z0-9+.-]*:/i.test(asset.url) ? asset.url : new URL(asset.url, worker.baseUrl()).href,
    type: "image",
    name: `${index + 1}-image`,
  }))
  await downloadAll(files, destDir, log, { fetchFor: worker.fetchFor })
  const failed = files.filter(file => !file.path || !fs.existsSync(file.path))
  if (failed.length) throw new Error("无法下载画布参考图片：" + failed.map(file => file.error || file.url).join("；"))
  return files.map(file => file.path)
}

function readDelivery(taskDir) {
  let record
  try { record = JSON.parse(fs.readFileSync(path.join(taskDir, "delivery.json"), "utf8")) }
  catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
  if (record?.taskId !== path.basename(taskDir) || record.kind !== "image" ||
      !["upload", "result", "delivered", "closed"].includes(record.stage) ||
      !record.file || path.basename(record.file) !== record.file) {
    throw new Error("本地画布图片回传记录无效")
  }
  return record
}

/** 判断是不是图片任务：看任务本身的标记，或这个任务目录里已有的回传记录 */
export function isImageTask(task, taskDir) {
  if (task?.taskKind === "image" || IMAGE_TASK_TYPES.has(String(task?.taskType || ""))) return true
  if (!taskDir) return false
  try { return JSON.parse(fs.readFileSync(path.join(taskDir, "delivery.json"), "utf8"))?.kind === "image" }
  catch { return false }
}

/** 从豆包工作返回的文件里挑出最后一张有效的图片 */
export function pickResultImage(files) {
  return (Array.isArray(files) ? files : []).filter(file => imageExtension(file)).at(-1)?.path || null
}

export async function executeImageTask(worker, task) {
  const { api, log } = worker
  const logError = (message, error) => worker.logError(message, error)
  const state = { phase: "处理中", progress: 0 }
  worker.taskStates.set(task.taskId, state)
  worker.currentTaskId = worker.taskStates.keys().next().value ?? null
  const started = Date.now()
  const recordId = "canvas_" + task.taskId
  const record = status => worker.onRecord({
    id: recordId, startedAt: started, time: new Date(started).toLocaleTimeString("zh-CN"),
    model: task.model, from: "画布图片", duration: ((Date.now() - started) / 1000).toFixed(1) + "s", status,
  })
  const taskDir = path.join(worker.creds.workDir, task.taskId)
  const journal = path.join(taskDir, "delivery.json")
  const lease = setInterval(() => {
    api.heartbeat(task.taskId, undefined, { phase: state.phase, progress: state.progress || 20 }).catch(() => {})
  }, 15000)
  lease.unref?.()
  let delivery
  let checkingDelivery = true
  try {
    record(task.deliveryOnly ? "待回传" : "处理中")
    delivery = worker.unsavedDeliveries.get(task.taskId) || readDelivery(taskDir)
    if (!delivery && task.deliveryOnly) throw new Error("找不到原任务的回传记录")
    checkingDelivery = false
    if (FINISHED_STAGES.has(delivery?.stage)) {
      record(delivery.stage === "delivered" ? "完成" : "已停止回传")
      return
    }
    if (!delivery) {
      state.phase = "下载参考图"
      state.progress = 10
      log(`领取画布图片任务 ${task.taskId}（${task.model}，${task.ratio}，${task.resolution || "默认尺寸"}）`)
      // 图片任务只下载图片参考，上游的视频素材不参与出图。
      const files = await downloadReferences(task, path.join(taskDir, "inputs"), message => log(message), worker)
      if (api.capabilities.workerReconcileV1 === true) {
        await api.heartbeat(task.taskId, undefined, { submissionState: "submitted", submissionTrackingVersion: 1 })
      }
      state.phase = "提交生成"
      state.progress = 30
      if (!worker.pool?.generateImage) throw new Error("当前版本的连接器不能生成图片，请更新连接器")
      log(`通过图片接口直接生成 ${task.model} / ${task.ratio}`)
      const scoped = worker.creds?.ownerScope ? { ...task, canvasOwnerScope: worker.creds.ownerScope } : task
      const result = await worker.pool.generateImage(scoped, files)
      const source = pickResultImage(result?.files)
      if (!source) throw new Error("豆包工作没有返回可用的图片")
      const outputDir = path.join(taskDir, "outputs")
      fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 })
      const output = path.join(outputDir, `image${imageExtension({ path: source })}`)
      fs.copyFileSync(source, output + ".part")
      fs.renameSync(output + ".part", output)
      delivery = { taskId: task.taskId, model: task.model, kind: "image", file: path.basename(output), stage: "upload" }
      writeJson(journal, delivery)
    }
    state.phase = "回传画布"
    state.progress = 90
    if (delivery.stage === "upload") {
      delivery.videoUrl = await api.upload(task.taskId, path.join(taskDir, "outputs", delivery.file), undefined, "image")
      delivery.stage = "result"
      writeJson(journal, delivery)
    }
    // 结果接口对重复提交的成功结果会原样确认，所以回传记录停在这一步时可以重发。
    await api.result(task.taskId, { status: "succeeded", imageUrl: delivery.videoUrl })
    delivery.stage = "delivered"
    writeJson(journal, delivery)
    record("完成")
    log(`画布图片任务 ${task.taskId} 已回传图片`)
  } catch (error) {
    if (checkingDelivery || delivery) {
      if (delivery && STOP_CODES.has(error.code)) {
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
          worker.unsavedDeliveries.delete(task.taskId)
        } catch (storageError) {
          worker.unsavedDeliveries.set(task.taskId, delivery)
          logError(`画布图片任务 ${task.taskId} 的回传记录暂时无法保存`, storageError)
        }
        if (worker.unsavedDeliveries.has(task.taskId) || !FINISHED_STAGES.has(delivery.stage)) worker.retryDelivery(task)
      }
      logError(`画布图片任务 ${task.taskId} 回传未确认`, error)
      return
    }
    // 豆包已明确报生成失败才算失败；图片已提交但没取回时记为待核对，不重新生成。
    if (error.code === "IMAGE_RESULT_PENDING" || error.code === "VIDEO_RESULT_PENDING") {
      record("待核对")
      log(`画布图片任务 ${task.taskId} 尚未确认结束，不报告生成失败`)
      return
    }
    record("失败")
    logError(`画布图片任务 ${task.taskId} 失败`, error)
    try {
      await api.result(task.taskId, {
        status: "failed",
        errorCode: "DOUBAO_GENERATION_FAILED",
        errorMessage: String(error.message || error).slice(0, 500),
      })
    } catch (reportError) {
      log("回传失败状态也没有成功：" + reportError.message)
    }
  } finally {
    clearInterval(lease)
    worker.taskStates.delete(task.taskId)
    worker.currentTaskId = worker.taskStates.keys().next().value ?? null
  }
}
