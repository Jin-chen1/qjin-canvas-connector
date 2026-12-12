// 画布豆包 Worker HTTP 客户端。协议见画布 DOUBAO_WORKER_API.md。
import { randomUUID } from "node:crypto"
import { openAsBlob, openSync, readSync, closeSync } from "node:fs"
import path from "node:path"
import { extFromMagic } from "./files.mjs"

export class CanvasApiError extends Error {
  constructor(message, status = 0, code = "NETWORK_ERROR") {
    super(message)
    this.status = status
    this.code = code
  }
}

export const BINDING_CODES = new Set([
  "DEVICE_BINDING_REQUIRED",
  "DEVICE_BOUND_ELSEWHERE",
  "DEVICE_NOT_BOUND",
  "DEVICE_MISMATCH",
  "WORKER_ID_MISMATCH",
  "SERVER_UPGRADE_REQUIRED",
  "DEVICE_BANNED",
])

export const DEFAULT_ROUTES = {
  connect: "api/canvas/doubao/workers/connect",
  deviceHeartbeat: "api/canvas/doubao/workers/heartbeat",
  claim: "api/canvas/doubao/tasks/claim",
  assigned: "api/canvas/doubao/tasks/assigned",
  release: "api/canvas/doubao/tasks/:taskId/release",
  heartbeat: "api/canvas/doubao/tasks/:taskId/heartbeat",
  upload: "api/canvas/doubao/upload",
  result: "api/canvas/doubao/tasks/:taskId/result",
  skillsSync: "api/canvas/doubao/skills/sync",
}

export class CanvasAPI {
  constructor({ baseUrl, token, workerId, deviceId, requestTimeoutMs = 30000, uploadTimeoutMs = 180000, routes = DEFAULT_ROUTES, fetchImpl = fetch } = {}) {
    this.baseUrl = String(baseUrl || "").replace(/\/+$/, "")
    this.token = token
    this.workerId = workerId
    this.deviceId = deviceId
    this.requestTimeoutMs = requestTimeoutMs
    this.uploadTimeoutMs = uploadTimeoutMs
    this.routes = routes
    this.fetchImpl = fetchImpl
    this.csrf = randomUUID()
    this.capabilities = {}
    this.binding = null
  }

  identity() {
    return { workerId: this.workerId, deviceId: this.deviceId }
  }

  route(name, taskId) {
    return this.routes[name].replaceAll(":taskId", encodeURIComponent(taskId || ""))
  }

  async request(route, data, { signal, timeoutMs } = {}) {
    const base = new URL(this.baseUrl.endsWith("/") ? this.baseUrl : this.baseUrl + "/")
    const url = new URL(route.replace(/^\//, ""), base)
    if (url.origin !== base.origin) throw new CanvasApiError("API 路径必须与画布同源", 0, "ORIGIN_MISMATCH")
    const headers = {
      Authorization: `Bearer ${this.token}`,
      "X-Suda-Csrf-Token": this.csrf,
      Cookie: `suda-csrf-token=${this.csrf}`,
    }
    let body = data
    if (!(data instanceof FormData)) {
      headers["Content-Type"] = "application/json"
      body = JSON.stringify(data ?? {})
    }
    let res
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body,
        credentials: "omit",
        redirect: "manual",
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs ?? this.requestTimeoutMs)])
          : AbortSignal.timeout(timeoutMs ?? this.requestTimeoutMs),
      })
    } catch (error) {
      throw new CanvasApiError(`网络请求未完成：${error?.message || error}`, 0, "NETWORK_ERROR")
    }
    if (res.status >= 300 && res.status < 400) {
      throw new CanvasApiError("画布接口发生地址跳转，未跟随跳转，也未向其他地址发送凭据", res.status, "CANVAS_REDIRECT")
    }
    const result = await res.json().catch(() => null)
    if (!res.ok || result?.success !== true) {
      const code = result?.error || (res.status === 401 ? "TOKEN_INVALID" : "INVALID_RESPONSE")
      const detail = result?.message || result?.errorMessage || ""
      throw new CanvasApiError(`Worker API：${code}（${res.status}）${detail ? "：" + detail : ""}`, res.status, code)
    }
    return result
  }

  async connect(info, signal) {
    this.binding = null
    this.capabilities = {}
    const result = await this.request(this.route("connect"), {
      ...info,
      ...this.identity(),
      apiVersion: 1,
      requiredCapabilities: ["deviceBindingV1", "imageTaskV1", "textTaskV1"],
    }, { signal })
    if (result.capabilities?.deviceBindingV1 !== true) {
      throw new CanvasApiError("画布版本尚未支持设备隔离，请先升级画布后端", 403, "SERVER_UPGRADE_REQUIRED")
    }
    const binding = result.binding
    if (!binding || binding.deviceId !== this.deviceId || binding.workerId !== this.workerId) {
      throw new CanvasApiError("设备绑定不匹配，请在画布检查本机绑定", 403, "DEVICE_BINDING_REQUIRED")
    }
    this.binding = binding
    this.capabilities = result.capabilities || {}
    return result
  }

  async deviceHeartbeat(info, signal) {
    return this.request(this.route("deviceHeartbeat"), { ...info, ...this.identity() }, { signal })
  }

  async claim(signal, requestId) {
    const result = await this.request(this.route("claim"), {
      ...this.identity(),
      ...(this.capabilities.workerReconcileV1 === true ? { submissionTrackingVersion: 1 } : {}),
      ...(this.capabilities.claimReplayV1 === true ? { requestId } : {}),
    }, { signal })
    if (!("task" in result)) throw new CanvasApiError("CLAIM_RESPONSE_MISSING_TASK", 502, "CLAIM_RESPONSE_MISSING_TASK")
    return result.task
  }

  async heartbeat(taskId, signal, progress = {}) {
    return this.request(this.route("heartbeat", taskId), { ...progress, ...this.identity() }, { signal })
  }

  uploadFilename(file, kind = "video") {
    const base = path.basename(file)
    let sniffed = ""
    try {
      const fd = openSync(file, "r")
      const buf = Buffer.alloc(32)
      const n = readSync(fd, buf, 0, 32, 0)
      closeSync(fd)
      sniffed = extFromMagic(buf.subarray(0, n))
    } catch {}
    if (!(kind === "image" ? /\.(png|jpg|webp)$/i : /\.(mp4|webm|mov)$/i).test(sniffed)) {
      throw new CanvasApiError("UPLOAD_FILE_NOT_VIDEO", 400, "UPLOAD_FILE_NOT_VIDEO")
    }
    const ext = path.extname(base)
    return (ext ? base.slice(0, -ext.length) : base) + sniffed
  }

  async upload(taskId, file, signal, kind = "video") {
    const form = new FormData()
    form.append("taskId", taskId)
    form.append("workerId", this.workerId)
    form.append("deviceId", this.deviceId)
    const filename = this.uploadFilename(file, kind)
    const mime = kind === "image"
        ? ({ ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp" })[path.extname(filename).toLowerCase()] || "image/jpeg"
        : filename.endsWith(".webm") ? "video/webm" : filename.endsWith(".mov") ? "video/quicktime" : "video/mp4"
    form.append("file", await openAsBlob(file, { type: mime }), filename)
    const result = await this.request(this.route("upload"), form, { signal, timeoutMs: this.uploadTimeoutMs })
    const url = result.url || result.videoUrl
    if (typeof url !== "string" || !(/^(https?:\/\/|\/(?!\/))/.test(url))) {
      throw new CanvasApiError("UPLOAD_RESPONSE_MISSING_URL", 502, "UPLOAD_RESPONSE_MISSING_URL")
    }
    return url
  }

  async result(taskId, payload, signal) {
    const { creditCost, ...rest } = payload
    return this.request(this.route("result", taskId), { ...rest, ...this.identity(), ...(creditCost != null ? { creditCost } : {}) }, { signal })
  }

  async syncSkills(skills, signal) {
    const result = await this.request(this.route("skillsSync"), { skills }, { signal })
    return result.synced ?? skills.length
  }
}
