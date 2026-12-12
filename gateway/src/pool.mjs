// 窗口池 + 调度器 + 执行器
//
//   Pool     启动/连接豆包工作，管理一组聊天窗口（最多 maxWindows 个），
//            任务来了分配空闲窗口，不够就新开，满了就排队。
//   Window   一个聊天窗口。run() 在里面跑一个工作任务：
//            新建任务 → 切模式 → 选模型 → 填输入框 → 发送 → 读回复。
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { App, Page, sleep, targets } from "../lib/cdp.mjs"
import { isChat, STATE, NEW_TASK, MENU, pickModel, fill, READ, tableFrom, MODELS, DoubaoError } from "../lib/doubao.mjs"
import { chatUrlOf } from "./config.mjs"
import { SSEReply } from "./sse.mjs"
import { attachFiles, findUrls, pickOutputs, preferOfficialOutputs } from "./files.mjs"

// 让后台窗口不被降速（8 个窗口同时跑时，后台窗口的页面会被系统节流，读到的回复会延迟）
const NO_THROTTLE = ["--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"]

const LIB = String.raw`
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const press = (el) => { for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window })); };
`
// setMode 切到「云电脑」或「本地电脑」（来自插件 CLOUD 脚本，改成可选）
const setMode = (label) => `(async () => { ${LIB}
  const want = ${JSON.stringify(label)};
  const b = $("[data-testid=chat_input_action_mode]");
  if (!b) return want === "本地电脑" ? "" : "no mode button";
  if (b.innerText.trim() === want) return "";
  press(b);
  let it;
  for (let i = 0; i < 20 && !it; i++) { await wait(100); it = $$("[role=menuitem]").find((e) => e.innerText.includes(want)); }
  if (!it) { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return "no " + want + " in the mode menu"; }
  press(it);
  for (let i = 0; i < 20; i++) { await wait(100); if (b.isConnected && b.innerText.trim() === want) return ""; }
  return "the mode stayed " + b.innerText.trim();
})()`

const MODE_LABEL = { cloud: "云电脑", local: "本地电脑" }

function hidewatchMacPath() {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, "hidewatch-mac") : "",
    path.join(here, "../../desktop/native/hidewatch-mac"),
  ].filter(Boolean)
  return candidates.find((p) => {
    try { return fs.existsSync(p) && fs.statSync(p).isFile() } catch { return false }
  })
}

const WIN_HIDE_PS = String.raw`Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class BgHide{ [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd,int nCmdShow); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd); [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc,IntPtr lParam); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd,out uint pid); public delegate bool EnumWindowsProc(IntPtr hWnd,IntPtr l); public static int Run(int[] pids){ int n=0; EnumWindows((h,l)=>{ uint pid; GetWindowThreadProcessId(h,out pid); if(Array.IndexOf(pids,(int)pid)>=0 && IsWindowVisible(h)) { ShowWindow(h,0); n++; } return true; },IntPtr.Zero); return n;} }';
$pids = @(Get-Process | Where-Object { $_.ProcessName -match 'DoubaoWork' } | ForEach-Object { $_.Id });
if ($pids.Count -gt 0) { [BgHide]::Run($pids) } else { 0 }`

const WIN_WATCH_PS = String.raw`Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class BgHide{ [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd,int nCmdShow); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd); [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc,IntPtr lParam); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd,out uint pid); public delegate bool EnumWindowsProc(IntPtr hWnd,IntPtr l); public static int Run(int[] pids){ int n=0; EnumWindows((h,l)=>{ uint pid; GetWindowThreadProcessId(h,out pid); if(Array.IndexOf(pids,(int)pid)>=0 && IsWindowVisible(h)) { ShowWindow(h,0); n++; } return true; },IntPtr.Zero); return n;} }';
while ($true) {
  $pids = @(Get-Process | Where-Object { $_.ProcessName -match 'DoubaoWork' } | ForEach-Object { $_.Id });
  if ($pids.Count -gt 0) { [void][BgHide]::Run($pids) }
  Start-Sleep -Milliseconds 800
}
`


// LINKS：回复消息里的链接（消息对象 + 视频/链接元素 + 大图），跳过前 skip 条（继续对话时不重复报旧产出）
const LINKS = (skip = 0) => `(() => {
  const out = [];
  for (const el of [...document.querySelectorAll("[data-testid=receive_message]")].slice(${Number(skip) || 0})) {
    const k = Object.keys(el).find((k) => k.startsWith("__reactFiber"));
    let f = k && el[k];
    for (let d = 0; f && d < 40; d++, f = f.return) { const m = f.memoizedProps && f.memoizedProps.message; if (m && m.content_blocks_v2) { out.push(JSON.stringify(m.content_blocks_v2)); break } }
    for (const v of el.querySelectorAll("video, source, a")) out.push(v.currentSrc || v.src || v.href || "");
    for (const v of el.querySelectorAll("img")) if (v.naturalWidth >= 256 || v.naturalHeight >= 256) out.push(v.currentSrc || v.src || "");
  }
  return out.join("\\n");
})()`
const COUNT = `document.querySelectorAll("[data-testid=receive_message]").length`
const isConnErr = (e) => /closed|connection|No target|context|Cannot find/i.test(String(e?.message ?? e))

// 豆包有时先回一句「视频已在后台生成中」，数据流就结束了，成片链接稍后才出现。
// 这类口头回复不能当成任务完成；普通文字回复或已经有产出文件的任务不受影响。
const BACKGROUND_VIDEO_PENDING_RE = /视频已在后台生成|完成后会直接把视频交付|正在为你生成视频|视频正在生成|委派执行生成并直接交付/

export function isBackgroundVideoPending(text) {
  return BACKGROUND_VIDEO_PENDING_RE.test(String(text ?? ""))
}

export function shouldWaitForOutputs(text, files) {
  return isBackgroundVideoPending(text) && !(files && files.length)
}

let seq = 0

class Window {
  constructor(pool, page, targetId) {
    this.pool = pool
    this.id = ++seq
    this.page = page
    this.targetId = targetId
    this.busy = false
    this.broken = false
    this.task = null
    this.done = 0
    this.history = []
    this.primed = null
    this.priming = null
    this.inflight = new Set()
    this.prepare()
  }

  // prepare：防降速 + 监听数据流
  async prepare() {
    const p = this.page
    try { await p.call("Emulation.setFocusEmulationEnabled", { enabled: true }) } catch {}
    try { await p.call("Page.setWebLifecycleState", { state: "active" }) } catch {}
    this.listen(p)
  }

  // listen：接住这个窗口里豆包的 /chat/completion 数据流，交给 SSEReply 解析
  listen(page) {
    let req = null // { id, dec, raw[] }
    const feed = (b64) => {
      if (!req || !b64) return
      const bytes = Buffer.from(b64, "base64")
      if (this.pool.cfg.captureSSE) req.raw.push(bytes)
      this.stream?.push(req.dec.decode(bytes, { stream: true }))
    }
    page.on("Network.responseReceived", async (p) => {
      if (!/\/chat\/completion/.test(p.response?.url ?? "")) return
      if (!this.armed) return // 不是我们发的任务（比如用户自己在窗口里操作）
      this.armed = false
      req = { id: p.requestId, dec: new TextDecoder(), raw: [] }
      this.stream = new SSEReply()
      try {
        const r = await page.call("Network.streamResourceContent", { requestId: p.requestId })
        if (r?.bufferedData && req?.id === p.requestId) feed(r.bufferedData)
      } catch {}
    })
    // 正在进行的上传请求（attachFiles 等它们结束）
    page.on("Network.requestWillBeSent", (p) => {
      const m = p.request?.method
      if ((m === "POST" || m === "PUT") && /upload|imagex|tos|vod|Apply|Commit|file/i.test(p.request?.url ?? "") && !/chat\/completion/.test(p.request.url)) this.inflight.add(p.requestId)
    })
    const settle = (p) => this.inflight.delete(p.requestId)
    page.on("Network.loadingFinished", settle)
    page.on("Network.loadingFailed", settle)
    page.on("Network.requestWillBeSent", (p) => {
      if (!this.pool.cfg.captureSSE || !/\/chat\/completion/.test(p.request?.url ?? "")) return
      if (p.request?.postData) this.pool.saveSample(Buffer.from(p.request.postData), "-request.json")
    })
    page.on("Network.dataReceived", (p) => { if (req && p.requestId === req.id) feed(p.data) })
    page.on("Network.loadingFinished", (p) => {
      if (!req || p.requestId !== req.id) return
      this.stream?.push(req.dec.decode())
      this.stream?.push("\n\n")
      this.stream?.end()
      if (this.pool.cfg.captureSSE) this.pool.saveSample(Buffer.concat(req.raw))
      req = null
    })
    page.on("Network.loadingFailed", (p) => { if (req && p.requestId === req.id) { this.stream?.end(); req = null } })
    page.call("Network.enable", {}).catch(() => {})
  }

  info() {
    return { id: this.id, busy: this.busy, broken: this.broken, task: this.task, done: this.done }
  }

  async eval(expr) {
    try {
      if (this.page?.closed) throw Error("DevTools connection closed")
      return await this.page.eval(expr)
    } catch (e) {
      if (!isConnErr(e)) throw e
      this.pool.log(`窗口 ${this.id} 操作时连接断开，正在找回…`)
      if (!(await this.reattach())) throw new DoubaoError("窗口连接断开且找不回来。", "doubao_ui")
      return await this.page.eval(expr)
    }
  }

  // reattach：连接断了（页面被替换/重载）就找回对应的页面
  async reattach() {
    const w = this
    for (let k = 0; k < 20; k++) {
      if (k) await sleep(500)
      const list = ((await targets(this.pool.port)) ?? []).filter((t) => t.type === "page" && this.pool.isChat(t.url) && t.webSocketDebuggerUrl)
      const taken = new Set(this.pool.windows.filter((x) => x !== w).map((x) => x.targetId))
      let t = list.find((x) => x.id === w.targetId)
      if (!t) t = list.filter((x) => !taken.has(x.id) && !w.history.includes(x.id)).sort((a, b) => (this.pool.born.get(b.id) ?? 0) - (this.pool.born.get(a.id) ?? 0))[0]
      if (!t) continue
      try {
        const page = new Page(t, globalThis.WebSocket)
        await page.ready
        try { w.page.close() } catch {}
        w.history.push(w.targetId)
        w.page = page
        w.targetId = t.id
        w.primed = null
        await w.prepare()
        this.pool.log(`窗口 ${w.id} 重新连上（${t.url}）`)
        return true
      } catch {}
    }
    return false
  }

  // prime：空闲时提前准备下一个任务（新建任务 → 默认模式 → 默认模型），请求来了直接填写发送
  prime() {
    if (this.priming || this.broken) return this.priming
    const cfg = this.pool.cfg
    this.primed = null
    this.priming = (async () => {
      try {
        const label = this.pool.labelOf(cfg.defaultModel)
        const modeLabel = MODE_LABEL[cfg.defaultMode] ?? MODE_LABEL.cloud
        if (await this.eval(NEW_TASK)) return
        if (await this.eval(setMode(modeLabel))) return
        if (await this.eval(pickModel(label))) return
        this.primed = { mode: modeLabel, label }
      } catch {} finally { this.priming = null }
    })()
    return this.priming
  }

  // openConversation：在这个窗口里打开已有的对话
  async openConversation(id) {
    const url = `${this.pool.chatUrl}/${id}`
    const loaded = async () => {
      for (let i = 0; i < 40; i++) {
        await sleep(250)
        const ok = await this.eval(`(() => { const ed = document.querySelector(".ProseMirror"); return !!(ed && ed.editor) && location.href.includes(${JSON.stringify(String(id))}) && document.querySelectorAll("[data-testid=receive_message], [data-testid=send_message]").length > 0 })()`).catch(() => false)
        if (ok) return true
      }
      return false
    }
    // 先试页面内跳转（快），不行再整页打开
    await this.eval(`(() => { history.pushState({}, "", ${JSON.stringify("/chat/" + id)}); dispatchEvent(new PopStateEvent("popstate")); })()`).catch(() => {})
    if (await loaded()) return
    await this.page.call("Page.navigate", { url }).catch(() => {})
    if (await loaded()) { await this.prepare(); return }
    throw new DoubaoError(`打不开对话 ${id}（可能已被删除）`, "doubao_conversation", { status: 404 })
  }

  // run 跑一个工作任务。onUpdate 收到每次读到的回复（{text, reasoning}）。
  // 读回复：优先用数据流（快），数据流读不到或对不上时退回读页面（稳）。
  async run({ prompt, model, mode, files = [], conversationId = "", idleMs, totalMs, signal, onUpdate = () => {} }) {
    const cfg = this.pool.cfg
    const IDLE = idleMs ?? cfg.idleTimeoutMs
    const TOTAL = totalMs ?? cfg.totalTimeoutMs
    const t0 = Date.now()
    const tm = {}
    const mark = (k) => { tm[k] = Date.now() - t0 }
    const step = async (expr, what, key) => {
      const why = await this.eval(expr)
      mark(key)
      if (why) throw new DoubaoError(`豆包${what}失败：${why}`, why === "upgrade" ? "doubao_upgrade" : "doubao_ui", why === "upgrade" ? { status: 403 } : {})
    }
    if (this.priming) await this.priming
    signal?.throwIfAborted()
    const s = await this.eval(STATE)
    if (!s?.signedIn) {
      this.pool.signedIn = false
      throw new DoubaoError("豆包工作没有登录。请在网关打开的豆包工作窗口里登录。", "doubao_signed_out", { status: 401 })
    }
    const label = this.pool.labelOf(model)
    const modeLabel = MODE_LABEL[mode] ?? MODE_LABEL.cloud
    // 窗口空闲时已经提前准备好（新建任务 + 模式 + 模型都一样，且还没发过消息）就直接用
    const ready = !conversationId && this.primed && this.primed.mode === modeLabel && this.primed.label === label && s.sends === 0 && s.input
    this.primed = null
    if (conversationId) {
      // 接着之前的对话说：打开那个对话（模式和模型沿用那个对话的）
      await this.openConversation(conversationId)
      mark("新建任务"); mark("切模式"); mark("选模型")
    } else if (ready) {
      tm["已预备"] = true
      mark("新建任务"); mark("切模式"); mark("选模型")
    } else {
      await step(NEW_TASK, "新建任务", "新建任务")
      await step(setMode(modeLabel), "切换模式", "切模式")
      const picked = await this.eval(pickModel(label))
      mark("选模型")
      if (picked === "upgrade") throw new DoubaoError(`${label} 需要升级豆包会员。`, "doubao_upgrade", { status: 403 })
      if (picked) throw new DoubaoError(`豆包选择模型失败：${picked}`, "doubao_ui")
    }
    if (files.length) {
      await attachFiles(this.page, files, {
        inflight: this.inflight,
        log: (m) => this.pool.log(`窗口 ${this.id} ${m}`),
        reattach: async () => (await this.reattach()) ? this.page : null,
      })
      mark("上传")
    }
    const n = await this.eval(fill(prompt))
    mark("填写")
    if (n < 0) throw new DoubaoError("豆包的输入框没有找到。", "doubao_ui")
    signal?.throwIfAborted()
    // 发送前记下页面上已有的回复，读页面时不把旧回复当成新回复
    const prev = await this.eval(READ).catch(() => null)
    const prevId = prev?.reply ? prev.id : null
    const prevSends = prev?.sends ?? 0
    const baseCount = await this.eval(COUNT).catch(() => 0)
    this.stream = null
    this.armed = true
    await this.page.key("Enter", { keyCode: 13, text: "\r" })
    mark("按发送")

    const collectFiles = async (r) => {
      // 产出文件：数据流里的链接 + 页面上所有回复里的链接
      const links = new Set(this.stream?.links() ?? findUrls(r.text))
      try { for (const u of findUrls(await this.eval(LINKS(baseCount)))) links.add(u) } catch {}
      return pickOutputs([...links])
    }
    let waitingBgVideo = false
    const shouldKeepWaiting = async (r, via) => {
      const files = await collectFiles(r)
      if (!shouldWaitForOutputs(r.text, files)) return files
      if (!waitingBgVideo) {
        waitingBgVideo = true
        this.pool.log(`窗口 ${this.id} ${via}已结束，但回复仍是后台生成、尚无成片，继续等待`)
      }
      return null
    }

    const done = async (r, via, files) => {
      const officialDir = path.join(this.pool.cfg.dataDir || os.tmpdir(), "outputs", "_official", String(Date.now()))
      r.files = await preferOfficialOutputs(this.page, files, {
        destDir: officialDir,
        skipMessages: baseCount,
        log: (m) => this.pool.log(`窗口 ${this.id} ${m}`),
        reattach: async () => (await this.reattach()) ? this.page : null,
      })
      r.conversationId = this.stream?.conversationId || (await this.eval(`(location.pathname.match(/chat\\/(\\d+)/) || [])[1] || ""`).catch(() => "")) || conversationId
      mark("完成")
      r.timings = tm
      r.via = via
      const f = (k) => (tm[k] != null ? (tm[k] / 1000).toFixed(1) + "s" : "-")
      this.pool.log(`窗口 ${this.id} 完成（${via}${tm["已预备"] ? "，已预备" : ""}${r.files.length ? `，产出 ${r.files.length} 个文件` : ""}）：新建 ${f("新建任务")} · 切模式 ${f("切模式")} · 选模型 ${f("选模型")}${tm["上传"] != null ? " · 上传 " + f("上传") : ""} · 发送 ${f("按发送")} · 豆包确认 ${f("豆包确认")} · 首字 ${f("首字")} · 完成 ${f("完成")}`)
      return r
    }

    let lastText = null, lastReasoning = null
    let changed = Date.now()
    const start = Date.now()
    let reconnects = 0
    let sent = false
    let useDom = false
    let tick = 0
    for (;;) {
      await sleep(100, signal)
      tick++
      const st = this.stream
      // ---- 数据流 ----
      if (st && !useDom) {
        if (st.acked && !sent) { sent = true; mark("豆包确认") }
        const text = st.text, reasoning = st.reasoning
        if (text !== lastText || reasoning !== lastReasoning) {
          if ((text || reasoning) && tm["首字"] == null) mark("首字")
          lastText = text; lastReasoning = reasoning
          changed = Date.now()
          if (text || reasoning) onUpdate({ text, reasoning })
        }
        if (st.error) { this.pool.log(`窗口 ${this.id} 数据流报错，改读页面：${st.error}`); useDom = true }
        else if (st.ended && !st.finished) { this.pool.log(`窗口 ${this.id} 数据流中途断开（长任务常见），改读页面`); useDom = true }
        else if (st.finished) {
          if (st.trustworthy()) {
            const result = { text, reasoning, finished: true, usage: st.usage, reason: st.reason, status: "" }
            const files = await shouldKeepWaiting(result, "数据流")
            if (files !== null) return await done(result, "数据流", files)
          } else {
            this.pool.log(`窗口 ${this.id} 数据流结果和摘要对不上，改读页面核对`)
            useDom = true
          }
        }
        // 数据流 5 秒没动静也没结束：顺便看一眼页面（不切换读取方式）
        if (!useDom && Date.now() - changed < 5000) continue
      } else if (!st && tick % 3 !== 0) {
        // 数据流还没出现：每 0.3 秒看一次页面就够了
        continue
      }
      // ---- 读页面（兜底）----
      let r
      try {
        r = await this.eval(READ)
      } catch (e) {
        if (!isConnErr(e) || ++reconnects > 5) throw e
        this.pool.log(`窗口 ${this.id} 连接断开，正在找回…`)
        if (!(await this.reattach())) throw new DoubaoError("窗口连接断开且找不回来。", "doubao_ui")
        continue
      }
      if (!sent) {
        if (r.sends > prevSends || this.stream) { sent = true; if (tm["豆包确认"] == null) mark("豆包确认") }
        else if (Date.now() - start > (files.length ? 60000 : 20000)) throw new DoubaoError("豆包没有发出这条消息。", "doubao_ui")
        else {
          // 带附件时可能还在处理，隔几秒再按一次发送
          if (tick % 50 === 0) { this.armed = true; await this.page.key("Enter", { keyCode: 13, text: "\r" }).catch(() => {}) }
          continue
        }
      }
      if (r.reply && prevId && r.id === prevId) r.reply = false // 还是发送前那条旧回复
      if (!r.reply) {
        if (Date.now() - start > IDLE) throw new DoubaoError(`豆包 ${Math.round(IDLE / 60000)} 分钟没有回复。`, "doubao_timeout", { status: 504 })
        continue
      }
      if (useDom || !st) {
        if (r.text !== lastText || r.reasoning !== lastReasoning) {
          if (tm["首字"] == null && (r.text || r.reasoning)) mark("首字")
          lastText = r.text; lastReasoning = r.reasoning
          changed = Date.now()
          onUpdate(r)
        }
      }
      if (r.finished) {
        if (!r.text && !r.reasoning && (r.error || !/^succeed/i.test(r.reason || "succeed")) && !findUrls(await this.eval(LINKS(baseCount)).catch(() => "")).length)
          throw new DoubaoError(`豆包没有回复（${r.status || r.reason || r.error || "unknown"}）`, "doubao_failed", { status: 502 })
        const files = await shouldKeepWaiting(r, "页面")
        if (files !== null) return await done(r, "页面", files)
      }
      if (Date.now() - changed > IDLE) throw new DoubaoError(`豆包的回复停了 ${Math.round(IDLE / 60000)} 分钟没动静。`, "doubao_timeout", { status: 504 })
      if (Date.now() - start > TOTAL) throw new DoubaoError(`任务超过 ${Math.round(TOTAL / 60000)} 分钟。`, "doubao_timeout", { status: 504 })
    }
  }
}

export class Pool {
  // isChatPage / chatUrl / extraArgs 可注入，便于测试
  constructor({ cfg, app, binary, log = console.log, isChatPage = isChat, chatUrl, extraArgs = [] }) {
    this.cfg = cfg
    this.appInfo = app
    this.isChat = isChatPage
    this.chatUrl = chatUrl ?? chatUrlOf(app)
    this.app = new App({ binary, dataDir: cfg.dataDir, owns: (list) => list.some((t) => isChatPage(t.url)), args: [...NO_THROTTLE, ...extraArgs] })
    this.log = log
    this.windows = []
    this.opening = 0
    this.waiters = []
    this.born = new Map()
    this.signedIn = false
    this.account = ""
    this.table = null
    this.port = 0
    this.browser = null
    this.sseDir = path.join(cfg.dataDir, "sse-samples")
    this.modelsFile = path.join(cfg.dataDir, "models.json")
  }

  // ---------- 启动 ----------
  async start() {
    this.port = await this.app.start({ timeout: 60000 })
    if(this.closed) throw Error("网关已暂停")
    this.log(`豆包工作已启动，调试端口 ${this.port}`)
    const v = await fetch(`http://127.0.0.1:${this.port}/json/version`).then((r) => r.json())
    this.browser = new Page({ webSocketDebuggerUrl: v.webSocketDebuggerUrl }, globalThis.WebSocket)
    await this.browser.ready
    this.browser.on("Target.targetCreated", ({ targetInfo: t }) => t.type === "page" && this.born.set(t.targetId, Date.now()))
    try { await this.browser.call("Target.setDiscoverTargets", { discover: true }) } catch {}

    let first = null
    for (let i = 0; i < 60 && !first; i++) {
      first = await Page.open(this.port, (t) => this.isChat(t.url)).catch(() => null)
      if (!first) await sleep(1000)
    }
    if (!first) throw new DoubaoError("豆包工作的对话窗口没有打开。", "doubao_no_window")
    const w = new Window(this, first, first.target.id)
    this.windows.push(w)

    await this.waitSignedIn(w)
    await this.loadModels(w)
    // 先拉起窗口看守，再藏已有窗口、再预开新窗口。Mac 上 createTarget 会把已隐藏的
    // 豆包工作重新显示出来，看守进程可用 AppKit 立刻 hide，不必再等 0.8 秒轮询。
    this.startHideWatch()
    await this.conceal(w.targetId)
    w.prime()
    for (let i = this.windows.length; i < this.cfg.warmWindows; i++) {
      try { await this.openWindow() } catch (e) { this.log("预开窗口失败：" + e.message) }
    }
    this.log(`窗口池就绪：${this.windows.length} 个窗口待命，上限 ${this.cfg.maxWindows}`)
  }

  async waitSignedIn(w) {
    let s = await w.eval(STATE).catch(() => null)
    for (let i = 0; i < 10 && !s?.signedIn; i++) { await sleep(1000); s = await w.eval(STATE).catch(() => null) }
    if (!s?.signedIn) {
      this.log("⚠️  豆包工作还没登录：请在弹出的豆包工作窗口里登录（这是网关单独的一份登录，和 magpie、你平时用的都不冲突）")
      for (;;) {
        if(this.closed) throw Error("网关已暂停")
        await sleep(2000)
        try { s = await w.eval(STATE) } catch {}
        if (s?.signedIn) break
      }
    }
    this.signedIn = true
    this.account = s.name
    this.log(`✅ 已登录：${s.name}`)
  }

  // ---------- 模型列表（读豆包自己的模型菜单） ----------
  async loadModels(w) {
    try {
      const d = JSON.parse(fs.readFileSync(this.modelsFile, "utf8"))
      if (d?.models && Date.now() - d.at < 6 * 3600 * 1000) { this.table = d.models; return }
    } catch {}
    try {
      let read = await w.eval(MENU)
      if (read?.error === "no model button") { await w.eval(NEW_TASK); read = await w.eval(MENU) }
      if (read?.rows?.length) {
        this.table = tableFrom(read.rows)
        fs.writeFileSync(this.modelsFile, JSON.stringify({ at: Date.now(), models: this.table }, null, 1))
        this.log(`读到 ${Object.keys(this.table).length} 个模型：${Object.values(this.table).map((m) => m.label).join("、")}`)
        return
      }
    } catch (e) { this.log("读取模型菜单失败：" + e.message) }
    this.table = this.table ?? { ...MODELS }
  }

  models() {
    return this.table ?? MODELS
  }

  // labelOf 把调用方给的模型（id 或菜单上的名字）换成菜单名字
  labelOf(model) {
    const t = this.models()
    const id = String(model || this.cfg.defaultModel).replace(/^doubao(-work)?\//, "")
    if (t[id]) return t[id].label
    const byLabel = Object.values(t).find((m) => m.label === id)
    if (byLabel) return byLabel.label
    throw new DoubaoError(`没有模型 ${id}。可用：${Object.keys(t).join(", ")}`, "model_not_found", { status: 404 })
  }

  // conceal：把工作窗从桌面拿走。窗口还在，并发和调用不受影响。
  // 登录完成前不调用。不设定时反复隐藏：反复改可见性和位置会频闪，还会抢焦点、干扰输入。
  // 只在窗口刚出现或任务结束后，若应用此时可见，才静默藏一次，不把焦点拉回豆园。
  async conceal(targetId) {
    if (process.platform !== "darwin" && this.browser && !this.browser.closed && targetId) {
      // Windows 可以把窗口移出屏幕且不会被系统拽回；macOS 会拽回边缘并闪一下，所以 Mac 只用系统隐藏。
      try {
        const { windowId } = await this.browser.call("Browser.getWindowForTarget", { targetId })
        await this.browser.call("Browser.setWindowBounds", {
          windowId,
          bounds: { windowState: "normal", left: -20000, top: 0, width: 1280, height: 800 },
        })
      } catch (e) {
        const msg = e?.message ?? String(e)
        if (!/Browser window not found/i.test(msg)) this.log("隐藏窗口失败：" + msg)
      }
    }
    this.hideAppFromDesktop()
  }

  // 静默看守：只读屏幕上有没有工作窗。没有就什么都不做（不调用系统事件，不影响输入）。
  // 只有真正露出来时才再藏一次。
  // Mac 还会把 52x52 assistant_button 这类残影（AXSystemDialog，应用隐藏后仍留在桌面上）移出屏幕。
  startHideWatch() {
    if (this._hideWatch || this.closed) return
    if (process.platform === "darwin") {
      const bin = hidewatchMacPath()
      if (bin) {
        this._attachHideWatch(bin, [])
        return
      }
      this.log("未找到 hidewatch-mac，窗口看守未启动")
      return
    }
    if (process.platform === "win32") {
      this._attachHideWatch("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", WIN_WATCH_PS])
    }
  }

  _attachHideWatch(cmd, args) {
    const child = execFile(cmd, args, { stdio: ["pipe", "pipe", "ignore"] })
    this._hideWatch = child
    child.unref?.()
    let buf = ""
    child.stdout?.on("data", (chunk) => {
      buf += String(chunk)
      if (buf.includes("NEED_HIDE")) {
        buf = ""
        if (!this.closed && this.signedIn) this.hideAppFromDesktop()
      }
    })
    child.on("exit", () => {
      if (this._hideWatch !== child) return
      this._hideWatch = null
      if (this.closed || !this.signedIn) return
      this._hideWatchRestart = setTimeout(() => {
        this._hideWatchRestart = null
        if (!this.closed && this.signedIn) this.startHideWatch()
      }, 2000)
    })
  }

  // 已经看不见就什么都不做，避免无意义的系统调用打断输入法或抢焦点。
  requestHide() {
    // Mac 窗口看守收到 HIDE 后立刻 NSRunningApplication.hide()，比再起一条 osascript 快得多。
    if (process.platform !== "darwin") return false
    const child = this._hideWatch
    if (!child?.stdin || child.killed || child.stdin.destroyed) return false
    try { return child.stdin.write("HIDE\n") } catch { return false }
  }
  hideAppFromDesktop() {
    this.requestHide()
    if (this._hidingApp) return
    this._hidingApp = true
    const done = () => { this._hidingApp = false }
    if (process.platform === "darwin") {
      execFile("/usr/bin/osascript", [
        "-e", 'tell application "System Events"',
        "-e", 'try',
        "-e", 'if exists process "DoubaoWork Browser" then',
        "-e", '  tell process "DoubaoWork Browser"',
        "-e", '    if visible is true or frontmost is true then set visible to false',
        "-e", '  end tell',
        "-e", 'end if',
        "-e", 'end try',
        "-e", 'try',
        "-e", 'if exists process "DoubaoWork" then',
        "-e", '  tell process "DoubaoWork"',
        "-e", '    if visible is true or frontmost is true then set visible to false',
        "-e", '  end tell',
        "-e", 'end if',
        "-e", 'end try',
        "-e", 'try',
        "-e", 'if exists process "豆包工作" then',
        "-e", '  tell process "豆包工作"',
        "-e", '    if visible is true or frontmost is true then set visible to false',
        "-e", '  end tell',
        "-e", 'end if',
        "-e", 'end try',
        "-e", 'try',
        "-e", 'if exists process "豆包工作浏览器" then',
        "-e", '  tell process "豆包工作浏览器"',
        "-e", '    if visible is true or frontmost is true then set visible to false',
        "-e", '  end tell',
        "-e", 'end if',
        "-e", 'end try',
        "-e", 'try',
        "-e", 'if exists process "DoubaoWork Browser Accessory" then',
        "-e", '  tell process "DoubaoWork Browser Accessory"',
        "-e", '    if visible is true or frontmost is true then set visible to false',
        "-e", '  end tell',
        "-e", 'end if',
        "-e", 'end try',
        "-e", 'end tell',
      ], done)
      return
    }
    if (process.platform === "win32") {
      execFile("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", WIN_HIDE_PS], done)
      return
    }
    done()
  }

  // ---------- 开窗口 ----------
  // ---------- 开窗口 ----------
  // ---------- 开窗口 ----------

  async openWindow() {
    this.opening++
    try {
      // Mac 上即使 background:true，createTarget 也会把已隐藏的豆包工作短暂显示出来。
      // 先通知窗口看守准备 hide，创建后再立刻藏一次，并在窗口出现的短时间里再催几次。
      this.hideAppFromDesktop()
      const { targetId } = await this.browser.call("Target.createTarget", { url: this.chatUrl, newWindow: true, background: true })
      this.conceal(targetId)
      this.requestHide()
      for (const ms of [30, 80, 160]) setTimeout(() => this.requestHide(), ms)
      for (let k = 0; k < 40; k++) {
        await sleep(500)
        const t = ((await targets(this.port)) ?? []).find((x) => x.id === targetId)
        if (!t?.webSocketDebuggerUrl) continue
        const page = new Page(t, globalThis.WebSocket)
        await page.ready
        for (let j = 0; j < 40; j++) {
          const s = await page.eval(STATE).catch(() => null)
          if (s?.signedIn && s.input) {
            const w = new Window(this, page, targetId)
            this.windows.push(w)
            await this.conceal(targetId)
            w.prime()
            this.log(`新开窗口 ${w.id}（共 ${this.windows.length} 个）`)
            return w
          }
          await sleep(500)
        }
        page.close()
        break
      }
      throw new DoubaoError("新窗口没有加载出对话页", "doubao_ui")
    } finally {
      this.opening--
    }
  }

  // ---------- 调度 ----------
  // acquire 拿一个空闲窗口；没有就新开；到上限就排队
  async acquire(signal) {
    for (;;) {
      signal?.throwIfAborted()
      this.windows = this.windows.filter((w) => !w.broken)
      const idle = this.windows.find((w) => !w.busy && w.primed) ?? this.windows.find((w) => !w.busy)
      if (idle) { idle.busy = true; return idle }
      if (this.windows.length + this.opening < this.cfg.maxWindows) {
        try {
          const w = await this.openWindow()
          if (!w.busy) { w.busy = true; return w }
        } catch (e) {
          this.log("开窗口失败：" + e.message)
          if (!this.windows.length) throw e
        }
        continue
      }
      await new Promise((resolve, reject) => {
        const waiter = { resolve, reject }
        this.waiters.push(waiter)
        signal?.addEventListener("abort", () => {
          this.waiters = this.waiters.filter((x) => x !== waiter)
          reject(signal.reason ?? Error("aborted"))
        }, { once: true })
      })
    }
  }

  release(w) {
    w.busy = false
    w.task = null
    if (w.page.closed) w.broken = true
    if (!w.broken) w.prime()
    const next = this.waiters.shift()
    if (next) next.resolve()
  }

  // ask：排队 → 拿窗口 → 跑 → 还窗口
  async ask(prompt, { model, mode, files, conversationId, idleMs, totalMs, signal, onUpdate, label = "" } = {}) {
    model = model || this.cfg.defaultModel
    mode = mode || this.cfg.defaultMode
    this.labelOf(model) // 先校验模型，避免排了半天队才报错
    const w = await this.acquire(signal)
    w.task = label || prompt.slice(0, 40)
    try {
      const r = await w.run({ prompt, model, mode, files, conversationId, idleMs, totalMs, signal, onUpdate })
      w.done++
      return r
    } catch (e) {
      if (isConnErr(e)) w.broken = true
      throw e
    } finally {
      this.release(w)
    }
  }

  status() {
    return {
      signedIn: this.signedIn,
      account: this.account,
      app: this.appInfo.name,
      maxWindows: this.cfg.maxWindows,
      windows: this.windows.map((w) => w.info()),
      busy: this.windows.filter((w) => w.busy).length,
      queued: this.waiters.length,
      opening: this.opening,
    }
  }

  // saveSample：保存最近 20 份原始数据流，排查问题用
  saveSample(buf, ext = ".txt") {
    try {
      fs.mkdirSync(this.sseDir, { recursive: true })
      fs.writeFileSync(path.join(this.sseDir, `${Date.now()}${ext}`), buf)
      const files = fs.readdirSync(this.sseDir).sort()
      for (const f of files.slice(0, Math.max(0, files.length - 40))) fs.unlinkSync(path.join(this.sseDir, f))
    } catch {}
  }

  close() {
    this.closed=true
    if (this._rehide) { clearInterval(this._rehide); this._rehide = null }
    if (this._hideWatchRestart) { clearTimeout(this._hideWatchRestart); this._hideWatchRestart = null }
    if (this._hideWatch) {
      try { this._hideWatch.kill("SIGTERM") } catch {}
      this._hideWatch = null
    }
    for (const w of this.windows) try { w.page.close() } catch {}
    try { this.browser?.close() } catch {}
  }
}
