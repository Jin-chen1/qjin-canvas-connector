// 画布文本任务：用本机已登录的豆包工作生成文字，再把全文回传给画布。
// 与图片、视频任务共用领取、心跳和结果接口；文字不经过上传接口。
const STOP_CODES = new Set(["INVALID_TASK_STATUS", "TASK_NOT_FOUND", "WORKER_MISMATCH", "DEVICE_MISMATCH"])

/** 文本任务的任务类型，与服务端下发的一致 */
export const TEXT_TASK_TYPE = "freezone_text_generate"

export function isTextTask(task) {
  return task?.taskKind === "text" || task?.taskType === TEXT_TASK_TYPE
}

/** 画布文字任务的要求：节点里的指令是写作要求，不是聊天，模型要直接产出正文 */
const CANVAS_TEXT_SYSTEM_PROMPT = [
  "你是画布里的文字生成助手。",
  "用户发来的是写作指令，请直接输出符合指令的成品文字。",
  "不要反问、不要寒暄、不要解释你在做什么，也不要复述指令。",
  "指令本身是一个问题时，直接给出完整可用的答案正文；只有指令明确要求对话形式时才对话。",
].join("")

/**
 * 把节点指令包装成写作要求再交给豆包工作。
 * 豆包对话接口没有可用的系统消息通道，所以这段要求放在同一个提示词的最前面；
 * 直接发原文时，豆包会按聊天助手的方式反问用户（实测「吃水果」得到一个反问）。
 */
function textPromptOf(prompt) {
  return `${CANVAS_TEXT_SYSTEM_PROMPT}\n\n写作要求：\n${prompt}`
}

/** 当前豆包工作账号可用的文字模型，随连接和心跳报给画布，供页面上的模型选择使用 */
export function textModelsOf(pool) {
  if (typeof pool?.models !== "function") return []
  let catalog
  try {
    catalog = pool.models()
  } catch {
    return []
  }
  if (!catalog || typeof catalog !== "object") return []
  return Object.entries(catalog)
    .filter(([, model]) => model && typeof model === "object")
    .map(([id, model]) => ({ id: String(id), label: String(model.label || id).slice(0, 64) }))
    .slice(0, 50)
}

export async function executeTextTask(worker, task) {
  const { api, log } = worker
  const state = { phase: "处理中", progress: 0, startedAt: Date.now() }
  worker.taskStates.set(task.taskId, state)
  worker.currentTaskId = worker.taskStates.keys().next().value ?? null
  const started = Date.now()
  const record = status => worker.onRecord({
    id: "canvas_" + task.taskId, startedAt: started, time: new Date(started).toLocaleTimeString("zh-CN"),
    model: task.model, from: "画布文字", duration: ((Date.now() - started) / 1000).toFixed(1) + "s", status,
  })
  const lease = setInterval(() => {
    api.heartbeat(task.taskId, undefined, { phase: state.phase, progress: state.progress || 20 }).catch(() => {})
  }, 15000)
  lease.unref?.()
  try {
    let delivery = worker.unsavedDeliveries.get(task.taskId)
    if (delivery?.kind !== "text") {
      if (task.deliveryOnly) throw new Error("找不到原任务的生成结果")
      record("处理中")
      if (!worker.pool?.ask) throw new Error("当前版本的连接器不能生成文字，请更新连接器")
      log(`领取画布文字任务 ${task.taskId}（${task.model || "auto"}）`)
      if (api.capabilities.workerReconcileV1 === true) {
        await api.heartbeat(task.taskId, undefined, { submissionState: "submitted", submissionTrackingVersion: 1 })
      }
      state.phase = "豆包工作生成中"
      state.progress = 30
      const result = await worker.pool.ask(textPromptOf(String(task.prompt || "")), {
        model: task.model || "auto",
        onUpdate: ({ text }) => {
          state.progress = Math.min(90, 30 + Math.floor(String(text || "").length / 40))
        },
      })
      const text = String(result?.text || "").trim()
      if (!text) throw new Error("豆包工作没有返回文字")
      delivery = { taskId: task.taskId, model: task.model, kind: "text", text, stage: "result" }
      worker.unsavedDeliveries.set(task.taskId, delivery)
    }
    record("待回传")
    // 结果接口对重复提交的成功结果会原样确认，所以回传未确认时可以重发同一段文字。
    await api.result(task.taskId, { status: "succeeded", text: delivery.text })
    worker.unsavedDeliveries.delete(task.taskId)
    record("完成")
    log(`画布文字任务 ${task.taskId} 已回传文字`)
  } catch (error) {
    // 文字已生成但回传未确认：留在内存里定时重发，不重新生成
    if (worker.unsavedDeliveries.get(task.taskId)?.kind === "text") {
      if (STOP_CODES.has(error.code)) {
        worker.unsavedDeliveries.delete(task.taskId)
        record("已停止回传")
      } else {
        record("待回传")
        worker.retryDelivery(task)
      }
      worker.logError(`画布文字任务 ${task.taskId} 回传未确认`, error)
    } else {
      record("失败")
      worker.logError(`画布文字任务 ${task.taskId} 失败`, error)
      try {
        await api.result(task.taskId, {
          status: "failed",
          errorCode: "DOUBAO_GENERATION_FAILED",
          errorMessage: String(error.message || error).slice(0, 500),
        })
      } catch (reportError) {
        log("回传失败状态也没有成功：" + reportError.message)
      }
    }
  } finally {
    clearInterval(lease)
    worker.taskStates.delete(task.taskId)
    worker.currentTaskId = worker.taskStates.keys().next().value ?? null
  }
}
