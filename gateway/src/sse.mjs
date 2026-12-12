// 解析豆包 /chat/completion 的数据流（text/event-stream）
//
// 豆包发回的事件（从真实样本整理）：
//   SSE_ACK            服务器收到了消息（= 已发送），带 conversation_id
//   FULL_MSG_NOTIFY    用户自己那条消息的回显（忽略）
//   STREAM_MSG_NOTIFY  回复消息开始，meta.message_id 是回复的 id
//   STREAM_CHUNK       patch_op 列表：
//                        patch_object 1   content_block：文字块，text 是"增量"，追加
//                        patch_object 50  ext：is_finish / finish_reason_chat / context_window_usage
//                        patch_object 111 tts_content（语音用，忽略）
//   CHUNK_DELTA        {"text": "..."} 追加到最近的文字块
//   SSE_REPLY_END      end_type 1 = 消息结束（带 brief 摘要），2/3 = 整个回答结束
//
// 块类型：10000 文字，10040 思考（它下面的文字块是推理过程），其余（计时、工具卡片等）忽略。
// 解析不了的情况交给页面读取兜底，所以这里只求"读得到的都对"。

import { findUrls } from "./files.mjs"

const TEXT = 10000
const THINK = 10040

export class SSEReply {
  constructor() {
    this.buf = ""
    this.blocks = new Map() // block_id -> { parent, text }
    this.thinking = new Set()
    this.last = null
    this.acked = false
    this.replyId = ""
    this.conversationId = ""
    this.messageDone = false // end_type 1
    this.finished = false // end_type 2/3（整个回答结束）
    this.ended = false // 数据流连接本身结束了
    this.brief = ""
    this.reason = ""
    this.usage = ""
    this.error = ""
    this.events = 0
    this.unknown = new Set()
    this.urls = new Set() // 回复里出现的所有链接（产出文件从这里挑）
    this.updatedAt = 0
  }

  // push 收一段原始数据（可能半截事件）
  push(chunk) {
    this.buf += chunk
    for (let i; (i = this.buf.indexOf("\n\n")) >= 0; ) {
      const raw = this.buf.slice(0, i)
      this.buf = this.buf.slice(i + 2)
      let ev = "message"
      const data = []
      for (const line of raw.split("\n")) {
        if (line.startsWith("event:")) ev = line.slice(6).trim()
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
      }
      if (!data.length) continue
      let d
      try { d = JSON.parse(data.join("\n")) } catch { continue }
      this.events++
      try { this.on(ev, d) } catch {}
    }
  }

  on(ev, d) {
    switch (ev) {
      case "SSE_ACK":
        this.acked = true
        this.conversationId = String(d?.ack_client_meta?.conversation_id ?? "")
        return
      case "STREAM_MSG_NOTIFY":
        this.replyId = String(d?.meta?.message_id ?? this.replyId)
        for (const b of d?.content?.content_block ?? []) this.block(b)
        this.ext(d?.content?.ext)
        return
      case "STREAM_CHUNK":
        for (const op of d?.patch_op ?? []) {
          if (op.patch_object === 1) for (const b of op.patch_value?.content_block ?? []) this.block(b)
          else if (op.patch_object === 50) this.ext(op.patch_value?.ext)
        }
        return
      case "CHUNK_DELTA":
        if (typeof d?.text === "string" && d.text) {
          if (!this.last) { this.last = { parent: "", text: "" }; this.blocks.set("_delta", this.last) }
          this.last.text += d.text
          this.updatedAt = Date.now()
        }
        return
      case "SSE_REPLY_END":
        if (d?.end_type === 1) {
          this.messageDone = true
          if (d?.msg_finish_attr?.brief) this.brief = String(d.msg_finish_attr.brief)
        } else if (d?.end_type >= 2) this.finished = true
        return
      case "FULL_MSG_NOTIFY":
      case "SSE_HEARTBEAT":
      case "STREAM_TIMEOUT_CONTROL":
        return
      default:
        if (/ERROR|FAIL/i.test(ev)) this.error = JSON.stringify(d).slice(0, 300)
        else this.unknown.add(ev)
    }
  }

  block(b) {
    if (!b?.block_id) return
    if (b.block_type !== TEXT) for (const u of findUrls(b.content)) this.urls.add(u)
    if (b.block_type === THINK) { this.thinking.add(b.block_id); return }
    if (b.block_type !== TEXT) return
    let blk = this.blocks.get(b.block_id)
    if (!blk) { blk = { parent: b.parent_id ?? "", text: "" }; this.blocks.set(b.block_id, blk) }
    if (b.parent_id) blk.parent = b.parent_id
    const t = b.content?.text_block?.text
    if (typeof t === "string" && t) {
      if (b.patch_type === 2) blk.text = t // 整块替换
      else blk.text += t // 增量追加
      this.updatedAt = Date.now()
    }
    this.last = blk
  }

  ext(e) {
    if (!e) return
    if (e.is_finish === "1") this.messageDone = true
    if (e.finish_reason_chat) this.reason = e.finish_reason_chat
    if (e.context_window_usage) this.usage = e.context_window_usage
  }

  // end：数据流连接结束。只有收到过"整个回答结束"才算完成；
  // 长任务里连接可能中途断开重连，这时交给页面读取兜底，不能当成已完成。
  end() {
    this.ended = true
  }

  // outputs：回复里的所有链接（非文字块里的 + 正文里的）
  links() {
    return [...new Set([...this.urls, ...findUrls(this.text)])]
  }

  get text() {
    let s = ""
    for (const b of this.blocks.values()) if (!this.thinking.has(b.parent)) s += b.text
    return s
  }

  get reasoning() {
    let s = ""
    for (const b of this.blocks.values()) if (this.thinking.has(b.parent)) s += b.text
    return s
  }

  // trustworthy：结束时用 brief 摘要核对一下拼出来的正文
  trustworthy() {
    const norm = (x) => String(x).replace(/[\s*_`#>\-]/g, "")
    const text = norm(this.text)
    if (!text) return false
    if (!this.brief) return true
    const head = norm(this.brief).slice(0, 12)
    return text.includes(head)
  }
}
