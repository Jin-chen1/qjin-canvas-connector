import assert from "node:assert/strict"
import test from "node:test"
import { executeTextTask, isTextTask, textModelsOf } from "../gateway/src/canvas-text.mjs"

function fakeWorker({ ask, result } = {}) {
  const calls = { result: [], retry: [], records: [], errors: [] }
  const worker = {
    api: {
      capabilities: { workerReconcileV1: true },
      heartbeat: async () => ({ success: true }),
      result: async (taskId, body) => {
        calls.result.push({ taskId, ...body })
        return result ? result(taskId, body) : { success: true }
      },
    },
    pool: { ask: ask || (async () => ({ text: "  生成的文字  " })) },
    taskStates: new Map(),
    unsavedDeliveries: new Map(),
    currentTaskId: null,
    log: () => {},
    logError: (message, error) => calls.errors.push(error?.message || String(error)),
    onRecord: entry => calls.records.push(entry.status),
    retryDelivery: task => calls.retry.push(task.taskId),
  }
  return { worker, calls }
}

test("按任务类型或任务类别识别文本任务", () => {
  assert.equal(isTextTask({ taskType: "freezone_text_generate" }), true)
  assert.equal(isTextTask({ taskKind: "text" }), true)
  assert.equal(isTextTask({ taskKind: "image", taskType: "freezone_image_gen" }), false)
  assert.equal(isTextTask(null), false)
})

test("把账号的模型目录整理成编号和名称", () => {
  assert.deepEqual(
    textModelsOf({ models: () => ({ auto: { label: "自动" }, "doubao-work-pro": { label: "专业版" } }) }),
    [{ id: "auto", label: "自动" }, { id: "doubao-work-pro", label: "专业版" }],
  )
  assert.deepEqual(textModelsOf({}), [])
  assert.deepEqual(textModelsOf({ models: () => { throw new Error("未登录") } }), [])
})

test("生成后把全文回传给画布", async () => {
  const { worker, calls } = fakeWorker()
  await executeTextTask(worker, { taskId: "t1", taskKind: "text", model: "doubao-work-pro", prompt: "写一句话" })
  assert.deepEqual(calls.result, [{ taskId: "t1", status: "succeeded", text: "生成的文字" }])
  assert.equal(worker.unsavedDeliveries.size, 0)
  assert.equal(worker.taskStates.size, 0)
  assert.equal(calls.records.at(-1), "完成")
})

test("回传未确认时保留文字等待重发，不重新生成", async () => {
  let asked = 0
  const { worker, calls } = fakeWorker({
    ask: async () => { asked += 1; return { text: "生成的文字" } },
    result: async () => { throw Object.assign(new Error("网络中断"), { code: "ECONNRESET" }) },
  })
  await executeTextTask(worker, { taskId: "t2", taskKind: "text", prompt: "写一句话" })
  assert.equal(asked, 1)
  assert.equal(worker.unsavedDeliveries.get("t2")?.text, "生成的文字")
  assert.deepEqual(calls.retry, ["t2"])
  assert.equal(calls.records.at(-1), "待回传")
})

test("重发时只回传已有文字，不再调用豆包工作", async () => {
  let asked = 0
  const { worker } = fakeWorker({ ask: async () => { asked += 1; return { text: "生成的文字" } } })
  worker.unsavedDeliveries.set("t3", { taskId: "t3", kind: "text", text: "已生成的文字", stage: "result" })
  await executeTextTask(worker, { taskId: "t3", deliveryOnly: true })
  assert.equal(asked, 0)
  assert.equal(worker.unsavedDeliveries.has("t3"), false)
})

test("豆包工作生成失败时回传失败", async () => {
  const { worker, calls } = fakeWorker({ ask: async () => { throw new Error("模型不可用") } })
  await executeTextTask(worker, { taskId: "t4", taskKind: "text", prompt: "写一句话" })
  assert.equal(calls.result[0].status, "failed")
  assert.equal(calls.result[0].errorMessage, "模型不可用")
  assert.equal(worker.unsavedDeliveries.size, 0)
})

test("豆包工作没有返回文字时按失败处理", async () => {
  const { worker, calls } = fakeWorker({ ask: async () => ({ text: "   " }) })
  await executeTextTask(worker, { taskId: "t5", taskKind: "text", prompt: "写一句话" })
  assert.equal(calls.result[0].status, "failed")
  assert.equal(calls.result[0].errorMessage, "豆包工作没有返回文字")
})

test("交给豆包工作的是写作要求，不是原文聊天", async () => {
  let seen
  const { worker, calls } = fakeWorker({ ask: async (prompt, options) => { seen = { prompt, options }; return { text: "正文" } } })
  await executeTextTask(worker, { taskId: "t6", taskKind: "text", model: "doubao-work-pro", prompt: "吃水果" })
  assert.match(seen.prompt, /直接输出符合指令的成品文字/)
  assert.match(seen.prompt, /写作要求：\n吃水果$/)
  assert.equal(seen.options.model, "doubao-work-pro")
  assert.deepEqual(calls.result, [{ taskId: "t6", status: "succeeded", text: "正文" }])
})
