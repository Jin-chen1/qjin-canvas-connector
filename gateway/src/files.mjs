// 文件进出：
//   prepareInputs  把调用方给的文件（本地路径 / 网址 / data: URL）都变成本机文件路径
//   attachFiles    把这些文件放进豆包输入框（通过页面里的文件输入框），并等上传完
//   findUrls       从豆包回复里找出产出的文件链接（视频、图片、文档……）
//   harvestOfficialDownloads  点豆包界面上的官方下载按钮拿成片
//   mergeOfficialOutputs      官方下载优先于对话里的预览地址
//   downloadAll    把产出文件下载到本地（已有本地路径的直接拷入产出目录）
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { sleep } from "../lib/cdp.mjs"

const EXT_BY_TYPE = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif", "video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm", "audio/mpeg": ".mp3", "audio/mp3": ".mp3", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/mp4": ".m4a", "audio/aac": ".aac", "application/pdf": ".pdf" }

const ALIAS_EXT = { ".jpeg": ".jpg", ".jpe": ".jpg" }
const sameExt = (a, b) => (ALIAS_EXT[a] ?? a) === (ALIAS_EXT[b] ?? b)

const safeName = (s) => String(s).replace(/[\\/:*?"<>|\s]+/g, "_").slice(-80) || "file"

// 把 Chrome 下载事件或调用方给的路径（含 file://、盘符、正斜杠）收成本机文件系统路径
export function toFsPath(input) {
  let s = String(input ?? "").trim().replace(/^["']|["']$/g, "")
  if (!s) return s
  if (/^file:/i.test(s)) {
    const raw = s
    try { s = fileURLToPath(s) } catch {
      try { s = decodeURIComponent(raw.replace(/^file:\/\/(localhost)?/i, "")) }
      catch { s = raw.replace(/^file:\/\/(localhost)?/i, "") }
    }
  }
  // POSIX 上 fileURLToPath("file:///C:/Users/x/a.mp4") 会得到 "/C:/Users/x/a.mp4"
  const drive = s.match(/^\/([A-Za-z]:.*)$/)
  if (drive) s = drive[1]
  if (/^[A-Za-z]:/.test(s)) s = s.replace(/\//g, "\\")
  return s
}

export function isPathInside(dir, fp, p = path) {
  const root = p.resolve(dir)
  const full = p.resolve(fp)
  const rel = p.relative(root, full)
  return rel !== "" && !rel.startsWith("..") && !p.isAbsolute(rel)
}


// 按文件头判断后缀。飞书/CDN 地址常带 .png，实际却是 jpeg，豆包有时会因此拒收。
export function extFromMagic(buf) {
  if (!buf || buf.length < 12) return ""
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return ".jpg"
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return ".png"
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return ".gif"
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b.toString("ascii", 8, 12) === "WEBP") return ".webp"
  if (b.toString("ascii", 0, 4) === "%PDF") return ".pdf"
  if (b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WAVE") return ".wav"
  if (b.toString("ascii", 0, 3) === "ID3" || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return ".mp3"
  if (b.length >= 8 && b.toString("ascii", 4, 8) === "ftyp") {
    const brand = b.toString("ascii", 8, 12)
    // HEIF/AVIF share the ISO BMFF container with MP4, but are still images.
    const brands = [brand]
    const end = Math.min(b.length, b.readUInt32BE(0))
    for (let i = 16; i + 4 <= end; i += 4) brands.push(b.toString("ascii", i, i + 4))
    if (brands.some((v) => /^(avif|avis)$/.test(v))) return ".avif"
    if (brands.some((v) => /^(heic|heix|hevc|hevx|heim|heis|hevm|hevs|mif1|msf1)$/.test(v))) return ".heic"
    if (/^qt/.test(brand)) return ".mov"
    if (/^(M4A|M4B|mp4a)/.test(brand)) return ".m4a"
    return ".mp4"
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return ".webm"
  return ""
}

export function correctFilename(name, buf, contentType) {
  const sniffed = extFromMagic(buf) || EXT_BY_TYPE[(contentType ?? "").split(";")[0].trim()] || ""
  if (!sniffed) return name
  const cur = path.extname(name)
  if (!cur) return name + sniffed
  if (!sameExt(cur.toLowerCase(), sniffed.toLowerCase())) return name.slice(0, -cur.length) + sniffed
  return name
}

// prepareInputs：返回本机绝对路径列表
export async function prepareInputs(list, dir) {
  const out = []
  for (const [i, item] of (list ?? []).entries()) {
    const src = typeof item === "string" ? item : item?.path ?? item?.url ?? item?.data
    const name = typeof item === "object" ? item?.name : undefined
    if (!src) continue
    if (/^data:/i.test(src)) {
      const m = src.match(/^data:([^;,]+)?(;base64)?,(.*)$/s)
      if (!m) throw Object.assign(Error(`第 ${i + 1} 个文件的 data URL 格式不对`), { status: 400 })
      fs.mkdirSync(dir, { recursive: true })
      const buf = m[2] ? Buffer.from(m[3], "base64") : Buffer.from(decodeURIComponent(m[3]))
      const p = path.join(dir, `${i + 1}-${safeName(correctFilename(name ?? "file", buf, m[1] ?? ""))}`)
      fs.writeFileSync(p, buf)
      out.push(p)
    } else if (/^https?:\/\//i.test(src)) {
      const r = await fetch(src, { signal: AbortSignal.timeout(300000) })
      if (!r.ok) throw Object.assign(Error(`下载第 ${i + 1} 个文件失败：HTTP ${r.status} ${src}`), { status: 400 })
      const buf = Buffer.from(await r.arrayBuffer())
      let base = name ?? decodeURIComponent(new URL(src).pathname.split("/").pop() || "file")
      base = correctFilename(base, buf, r.headers.get("content-type") ?? "")
      fs.mkdirSync(dir, { recursive: true })
      const p = path.join(dir, `${i + 1}-${safeName(base)}`)
      fs.writeFileSync(p, buf)
      out.push(p)
    } else {
      const p = path.resolve(toFsPath(src.replace(/^~(?=$|[\\/])/, os.homedir())))
      if (!fs.existsSync(p)) throw Object.assign(Error(`文件不存在：${p}`), { status: 400 })
      out.push(p)
    }
  }
  return out
}

// 从 OpenAI 格式的消息里取出图片/文件（image_url、input_image、input_file）
export function filesFromMessages(messages) {
  const out = []
  for (const m of messages ?? []) {
    if (m?.role !== "user" || !Array.isArray(m.content)) continue
    for (const p of m.content) {
      if (p?.type === "image_url") out.push(typeof p.image_url === "string" ? p.image_url : p.image_url?.url)
      else if (p?.type === "input_image") out.push(p.image_url ?? p.url)
      else if (p?.type === "input_file" || p?.type === "file") out.push(p.file_data ?? p.file?.file_data ?? p.file_url ?? p.url)
    }
  }
  return out.filter(Boolean)
}

// ---------- 上传到豆包 ----------
// 上传：先找页面里现成的 <input type=file>；没有就把文件"拖"进输入框。
// （不点上传按钮：豆包工作的按钮会弹出 Mac 系统的打开文件窗口，挡在屏幕上又关不掉。）

export async function attachFiles(page, paths, { inflight, log = () => {}, reattach } = {}) {
  paths = (paths ?? []).map(toFsPath).filter(Boolean)
  if (!paths.length) return
  const recover = async (e, why) => {
    if (!reattach || !/closed|connection|No target|context|Cannot find/i.test(String(e?.message ?? e))) return false
    log(`${why}时连接断开，正在找回…`)
    const next = await reattach()
    if (!next) return false
    page = next
    return true
  }
  if (page?.closed && reattach) {
    const next = await reattach()
    if (next) page = next
  }
  const names = paths.map((p) => path.basename(p))
  const cleared = await clearAttachments(page).catch(() => 0)
  if (cleared) log(`已清掉输入框里残留的旧附件`)

  const beforeCards = await countAttachments(page).catch(() => 0)
  let method = ""

  try {
    if (await attachViaChooser(page, paths, log)) method = "上传按钮"
  } catch (e) {
    log(`上传按钮方案未成功：${e.message}`)
  }

  if (!method) {
    const target = await pickFileInput(page).catch(() => null)
    if (target) {
      if (target.multiple || paths.length === 1) await page.call("DOM.setFileInputFiles", { nodeId: target.id, files: paths })
      else for (const p of paths) { await page.call("DOM.setFileInputFiles", { nodeId: target.id, files: [p] }); await sleep(800) }
      method = "页面文件框"
    }
  }

  if (!method) {
    try {
      if (await attachViaPageDrop(page, paths)) method = "页面拖放"
    } catch (e) {
      log(`页面拖放未成功：${e.message}`)
    }
  }

  if (!method) {
    await attachViaSystemDrag(page, paths)
    method = "系统拖放"
  }

  log(`已用${method}把 ${paths.length} 个文件交给输入框（${names.join("、")}）`)

  const seen = inflight?.size ?? 0
  let ok = false
  let seenAs = ""
  let lastErr = ""
  for (let i = 0; i < 40 && !ok; i++) {
    await sleep(300)
    let state = { named: false, cards: 0 }
    try { state = await attachmentState(page, names) }
    catch (e) {
      lastErr = e.message
      if (await recover(e, "附件检测")) lastErr = ""
      continue
    }
    if ((inflight?.size ?? 0) > seen) { ok = true; seenAs = "上传请求"; break }
    if (state.named) { ok = true; seenAs = "附件名"; break }
    if (state.cards > beforeCards) { ok = true; seenAs = "附件卡片"; break }
  }
  if (!ok) {
    if (lastErr) log(`附件检测过程有报错：${lastErr}`)
    throw Object.assign(Error("没能把文件交到豆包输入框（豆包没接收这个文件）"), { code: "doubao_upload", status: 502 })
  }
  log(`豆包已接收 ${paths.length} 个文件（${seenAs}）`)
  try { await waitUploads(page, inflight, paths) }
  catch (e) {
    if (await recover(e, "等待上传")) await waitUploads(page, inflight, paths)
    else throw e
  }
}


async function clickAt(page, x, y) {
  await page.call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y })
  await page.call("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 })
  await page.call("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 })
}

async function clearAttachments(page) {
  let total = 0
  for (let i = 0; i < 6; i++) {
    const n = await page.eval(`(() => {
      const btns = [...document.querySelectorAll("[data-testid=attachment-delete-btn]")];
      for (const b of btns) b.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
      return btns.length;
    })()`)
    if (!n) break
    total += n
    await sleep(250)
  }
  return total
}

// 先拦截系统「打开文件」窗口，再点上传菜单里的「上传文件或图片」，把本地文件直接交给豆包。
async function attachViaChooser(page, paths, log) {
  await page.call("Page.enable")
  await page.call("Page.setInterceptFileChooserDialog", { enabled: true })
  let opened = null
  page.on("Page.fileChooserOpened", (p) => { opened = p })
  const waitOpen = async (ms) => {
    const until = Date.now() + ms
    while (!opened && Date.now() < until) await sleep(50)
    return opened
  }
  try {
    const btn = await page.eval(`(() => {
      const b = document.querySelector("[data-testid=upload_file_button]");
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return r.width && r.height ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
    })()`)
    if (!btn) return false
    await clickAt(page, btn.x, btn.y)
    if (!(await waitOpen(500))) {
      const item = await page.eval(`(() => {
        const el = [...document.querySelectorAll("[role=option], [role=menuitem]")].find((e) => /上传文件或图片|上传文件|本地文件/.test((e.innerText || "").trim()));
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return r.width && r.height ? { x: r.x + r.width / 2, y: r.y + r.height / 2, text: (el.innerText || "").trim().split("\\n")[0] } : null;
      })()`)
      if (!item) {
        await page.key("Escape").catch(() => {})
        return false
      }
      log(`已点上传菜单「${item.text}」`)
      await clickAt(page, item.x, item.y)
    }
    const ev = await waitOpen(8000)
    if (!ev?.backendNodeId) {
      await page.key("Escape").catch(() => {})
      return false
    }
    await page.call("DOM.setFileInputFiles", { backendNodeId: ev.backendNodeId, files: paths })
    return true
  } finally {
    await page.call("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {})
  }
}

async function pickFileInput(page) {
  const doc = await page.call("DOM.getDocument", { depth: -1, pierce: true })
  const { nodeIds = [] } = await page.call("DOM.querySelectorAll", { nodeId: doc.root.nodeId, selector: "input[type=file]" })
  const inputs = []
  for (const id of nodeIds) {
    const { attributes = [] } = await page.call("DOM.getAttributes", { nodeId: id }).catch(() => ({}))
    const a = {}
    for (let i = 0; i < attributes.length; i += 2) a[attributes[i]] = attributes[i + 1]
    if (a.id === "__bean_file_input") continue
    inputs.push({ id, accept: a.accept ?? "", multiple: "multiple" in a })
  }
  inputs.sort((x, y) => score(y) - score(x))
  return inputs[0] ?? null
}

// 把文件放进隐藏的文件框，再用页面里的真实 File 对象触发拖放。
async function attachViaPageDrop(page, paths) {
  await page.eval(`(() => {
    let el = document.getElementById("__bean_file_input");
    if (el) el.remove();
    el = document.createElement("input");
    el.type = "file";
    el.multiple = true;
    el.id = "__bean_file_input";
    el.style.cssText = "position:fixed;left:-8px;top:-8px;width:1px;height:1px;opacity:0;";
    document.body.appendChild(el);
  })()`)
  const doc = await page.call("DOM.getDocument", { depth: 0 })
  const { nodeId } = await page.call("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "#__bean_file_input" })
  if (!nodeId) return false
  await page.call("DOM.setFileInputFiles", { nodeId, files: paths })
  return await page.eval(`(() => {
    const input = document.getElementById("__bean_file_input");
    const files = input?.files;
    if (!files?.length) { input?.remove(); return false; }
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(f);
    const fire = (type, target) => target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
    const box = document.querySelector("[data-testid=chat_input]") || document.querySelector(".ProseMirror") || document.body;
    fire("dragenter", box);
    fire("dragover", box);
    const zone = document.querySelector("[data-testid=file_drop_area]");
    const dest = (zone && zone.getBoundingClientRect().width > 0) ? zone : (document.querySelector(".ProseMirror") || box);
    fire("dragover", dest);
    fire("drop", dest);
    input.remove();
    return true;
  })()`)
}

async function attachViaSystemDrag(page, paths) {
  const pointOf = (sel) => page.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(sel).replace("`", "\\`")});
    const r = el?.getBoundingClientRect();
    return r && r.width && r.height ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  })()`)
  let box = await pointOf(".ProseMirror") || await pointOf("[data-testid=chat_input_input]") || await pointOf("[data-testid=chat_input]")
  if (!box) throw Object.assign(Error("豆包页面里没找到输入框，没法把文件拖进去"), { code: "doubao_upload", status: 502 })
  const data = { items: [], files: paths, dragOperationsMask: 1 }
  await page.call("Input.dispatchDragEvent", { type: "dragEnter", x: box.x, y: box.y, data })
  await sleep(80)
  box = await pointOf("[data-testid=file_drop_area]") || box
  await page.call("Input.dispatchDragEvent", { type: "dragOver", x: box.x, y: box.y, data })
  await sleep(80)
  await page.call("Input.dispatchDragEvent", { type: "drop", x: box.x, y: box.y, data })
}

const ATTACH_SEL = "[data-testid=attachment-image-card],[data-testid=attachment-video-card],[data-testid=attachment-file-card],[data-testid=carousel-item]"

async function countAttachments(page) {
  return await page.eval(`document.querySelectorAll(${JSON.stringify(ATTACH_SEL)}).length`)
}

async function attachmentState(page, names) {
  return await page.eval(`(() => {
    const names = ${JSON.stringify(names).replace("`", "\\`")};
    const stems = names.map((n) => n.replace(/\\.[^.]+$/, ""));
    const cards = document.querySelectorAll(${JSON.stringify(ATTACH_SEL)}).length;
    const labels = [...document.querySelectorAll(${JSON.stringify(ATTACH_SEL)} + ", [data-testid=attachment_area] [aria-label], [data-testid=mdbox_image] img")]
      .map((el) => [el.getAttribute("aria-label"), el.getAttribute("alt"), el.getAttribute("title"), el.innerText].filter(Boolean).join(" "))
      .join("\\n");
    const t = (document.body.innerText || "") + "\\n" + labels;
    const named = names.some((n, i) => t.includes(n) || (stems[i] && t.includes(stems[i])));
    return { named, cards };
  })()`)
}

const score = (x) => (x.multiple ? 2 : 0) + (!x.accept || /\*|video|image/.test(x.accept) ? 1 : 0)

// waitUploads：等上传请求都结束、页面上没有"上传中"的进度
async function waitUploads(page, inflight, paths) {
  const big = paths.reduce((s, p) => s + (fs.statSync(p).size || 0), 0)
  const until = Date.now() + Math.max(120000, (big / (256 * 1024)) * 1000) // 至少 2 分钟，按 256KB/s 估算上限
  await sleep(1500)
  let quiet = 0
  while (Date.now() < until) {
    const uploading = await page.eval(`(() => {
      const t = document.body.innerText;
      return !!document.querySelector("[role=progressbar]") || /上传中|正在上传|uploading/i.test(t);
    })()`).catch(() => false)
    const busy = uploading || (inflight?.size ?? 0) > 0
    quiet = busy ? 0 : quiet + 1
    if (quiet >= 3) return
    await sleep(500)
  }
}

// ---------- 产出文件 ----------
const URL_RE = /https?:\/\/[^\s"'<>\\)\]}]+/g
const MEDIA_EXT = /\.(mp4|mov|webm|m3u8|png|jpe?g|webp|gif|pdf|docx?|xlsx?|pptx?|zip|mp3|wav|m4a|csv|txt|md|html)(?=$|[?#])/i
const MEDIA_HOST = /(aka\.doubaocdn\.com|byteimg|imagex|bytecdn|ibytedtos|tos-cn|volces|douyinvod|bytevod|vod-|v\d+-default\.douyin\.com|snssdk\.com\/video|doubao\.com\/.*(file|video|image))/i

export function findUrls(value) {
  const s = typeof value === "string" ? value : JSON.stringify(value ?? "")
  return [...new Set((s.match(URL_RE) ?? []).map((u) => u.replace(/[.,;:，。]+$/, "")))]
}

export function typeOf(url) {
  const src = String(url ?? "")
  const trimmed = src.split("#")[0].split("?")[0]
  const name = trimmed.split(/[\\/]/).pop() || trimmed
  const ext = (name.match(MEDIA_EXT)?.[1] ?? "").toLowerCase()
  if (/mp4|mov|webm|m3u8/.test(ext)) return "video"
  if (/png|jpe?g|webp|gif/.test(ext)) return "image"
  if (/mp3|wav|m4a/.test(ext)) return "audio"
  if (ext) return "file"
  // 目录名（如 Windows 的 Videos）不应影响类型；只对网址用关键词判断
  if (/^https?:/i.test(src)) {
    if (/v\d+-default\.douyin\.com|snssdk\.com\/video|video|vod/i.test(src)) return "video"
    if (/image|tplv/i.test(src)) return "image"
  }
  return "link"
}

// pickOutputs：只留像"产出文件"的链接（媒体/文档扩展名，或字节的媒体域名），去重
// 豆包界面自己的图标/素材（静态资源 CDN），不是产出
const UI_ASSET = /(-static\.bytednsdoc\.com|static\.bytednsdoc|\/obj\/eden-cn\/|tool_icon|\/icons?\/|_icon[._]|thinking_(dark|light)|(light|dark)_[a-z]+\.png|lf\d+-cdn-tos\.bytegoofy|\.svg(\?|$))/i

export function pickOutputs(urls) {
  const seen = new Set()
  const out = []
  for (const url of urls) {
    if (UI_ASSET.test(url)) continue
    if (!(MEDIA_EXT.test(url) || MEDIA_HOST.test(url))) continue
    const key = url.split("?")[0]
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ url, type: typeOf(url) })
  }
  return out
}

function readFileHead(file, size = 64) {
  const fd = fs.openSync(file, "r")
  try {
    const buf = Buffer.alloc(size)
    const n = fs.readSync(fd, buf, 0, size, 0)
    return buf.subarray(0, n)
  } finally {
    fs.closeSync(fd)
  }
}

function finalizeDownloadedFile(file, dest, contentType = "") {
  const head = readFileHead(dest)
  const corrected = correctFilename(path.basename(dest), head, contentType)
  let finalPath = dest
  if (corrected !== path.basename(dest)) {
    finalPath = path.join(path.dirname(dest), corrected)
    if (path.resolve(finalPath) !== path.resolve(dest)) fs.renameSync(dest, finalPath)
  }
  const ext = (extFromMagic(head) || path.extname(finalPath)).toLowerCase()
  if (file.type === "video" && !/\.(mp4|mov|webm)$/i.test(ext)) {
    file.error = "下载结果不是视频文件"
    delete file.path
    try { fs.unlinkSync(finalPath) } catch {}
    return
  }
  file.path = finalPath
  if (/\.(mp4|mov|webm)$/i.test(ext)) file.type = "video"
  else if (/\.(png|jpe?g|webp|gif|heic|avif)$/i.test(ext)) file.type = "image"
}

/** 日志/回写用：只保留协议、主机和路径，去掉 query 里的 sign/token。 */
export function sanitizeAssetUrl(url) {
  const raw = String(url ?? "").trim()
  if (!raw) return "(empty-url)"
  try {
    const u = new URL(raw)
    const host = u.host || u.hostname || ""
    return `${u.protocol}//${host}${u.pathname}`
  } catch {
    return raw.split(/[?#]/, 1)[0] || "(invalid-url)"
  }
}

/** 把 Node fetch 的 message、cause.code、HTTP 状态和消毒后的 URL 拼成一句。 */
export function describeFetchFailure(error, { status, url } = {}) {
  const parts = []
  if (status) parts.push(`HTTP ${status}`)
  const message = error == null ? "" : String(error?.message ?? error)
  if (message && message !== (status ? `HTTP ${status}` : "") && !parts.includes(message)) parts.push(message)
  const cause = error?.cause
  const code = cause?.code || error?.code
  if (code && !parts.includes(String(code))) parts.push(String(code))
  const causeMessage = cause?.message ? String(cause.message) : ""
  if (causeMessage && causeMessage !== message) parts.push(causeMessage)
  if (cause?.syscall && !parts.includes(String(cause.syscall))) parts.push(String(cause.syscall))
  if (url) parts.push(sanitizeAssetUrl(url))
  return parts.filter(Boolean).join(" ") || "unknown error"
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504])
const RETRYABLE_CODE = /UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_SOCKET|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH/i

export function isRetryableDownloadError(error, status) {
  if (status && RETRYABLE_STATUS.has(status)) return true
  if (status && status >= 400 && status < 500) return false
  const code = error?.cause?.code || error?.code || ""
  const message = String(error?.message ?? error ?? "")
  if (RETRYABLE_CODE.test(String(code)) || RETRYABLE_CODE.test(message)) return true
  if (message === "fetch failed") return true
  return false
}

export async function downloadAll(files, dir, log = () => {}, options = {}) {
  const attempts = Math.max(1, Number.isFinite(Number(options.attempts)) ? Number(options.attempts) : 4)
  const delayMs = Number.isFinite(Number(options.delayMs)) ? Math.max(0, Number(options.delayMs)) : 1500
  for (const [i, f] of files.entries()) {
    try {
      fs.mkdirSync(dir, { recursive: true })
      const src = f.path ? toFsPath(f.path) : ""
      if (src && fs.existsSync(src)) {
        const dest = path.join(dir, `${i + 1}-${safeName(path.basename(src))}`)
        if (path.resolve(src) !== path.resolve(dest)) {
          let last
          for (let t = 0; t < 6; t++) {
            try { fs.copyFileSync(src, dest); last = null; break }
            catch (e) { last = e; await sleep(250) }
          }
          if (last) throw last
        }
        finalizeDownloadedFile(f, dest)
        continue
      }
      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          const r = await (options.fetchFor?.(f.url) || fetch)(f.url, { signal: AbortSignal.timeout(600000) })
          if (!r.ok) {
            f.error = describeFetchFailure(new Error(`HTTP ${r.status}`), { status: r.status, url: f.url })
            if (attempt < attempts && isRetryableDownloadError(null, r.status)) {
              log(`下载参考素材失败，将重试：${f.error}`)
              await sleep(delayMs * attempt)
              continue
            }
            break
          }
          const buf = Buffer.from(await r.arrayBuffer())
          let base = decodeURIComponent((() => {
            try { return new URL(f.url).pathname.split("/").pop() || "" } catch { return "" }
          })() || f.type || "file").replace(/~.*$/, "")
          base = correctFilename(base, buf, r.headers.get("content-type") ?? "")
          const dest = path.join(dir, `${i + 1}-${safeName(base)}`)
          fs.writeFileSync(dest, buf)
          finalizeDownloadedFile(f, dest, r.headers.get("content-type") ?? "")
          delete f.error
          break
        } catch (e) {
          f.error = describeFetchFailure(e, { url: f.url })
          if (attempt < attempts && isRetryableDownloadError(e)) {
            log(`下载参考素材失败，将重试：${f.error}`)
            await sleep(delayMs * attempt)
            continue
          }
          break
        }
      }
    } catch (e) { f.error = describeFetchFailure(e, { url: f.url }) }
  }
  const ok = files.filter((file) => file.path).length
  if (files.length) log(`下载产出文件 ${ok}/${files.length} 个 → ${dir}`)
  const failed = files.filter((file) => !file.path && file.error)
  for (const file of failed) log(`下载失败：${file.error}`)
  return files
}

export function mergeOfficialOutputs(cdnFiles, officialFiles) {
  if (!officialFiles?.length) return cdnFiles ?? []
  const types = new Set(officialFiles.map((f) => f.type).filter(Boolean))
  const kept = (cdnFiles ?? []).filter((f) => !types.has(f.type))
  return [...officialFiles, ...kept]
}

const isTempDownload = (n) => !n || /^\./.test(n) || /\.(crdownload|download|tmp|part|partial)$/i.test(n) || /^Unconfirmed/i.test(n) || /Zone\.Identifier$/i.test(n)

const existingPath = (p) => {
  const n = toFsPath(p)
  try { return n && fs.existsSync(n) ? n : "" } catch { return "" }
}

export async function harvestOfficialDownloads(page, { destDir, skipMessages = 0, log = () => {} } = {}) {
  if (!page || !destDir) return []
  destDir = path.resolve(destDir)
  fs.mkdirSync(destDir, { recursive: true })
  const downloads = []
  let listening = true
  const onBegin = (p) => { if (listening && p) downloads.push({ ...p }) }
  const onProg = (p) => {
    if (!listening || !p) return
    const d = downloads.find((x) => x.guid === p.guid)
    if (d) Object.assign(d, p)
    else downloads.push({ ...p })
  }
  page.on("Browser.downloadWillBegin", onBegin)
  page.on("Page.downloadWillBegin", onBegin)
  page.on("Browser.downloadProgress", onProg)
  page.on("Page.downloadProgress", onProg)

  const out = []
  const downloadDirs = [destDir]
  for (const d of [path.join(os.homedir(), "Downloads"), path.join(os.homedir(), "下载")]) {
    try { if (fs.existsSync(d) && fs.statSync(d).isDirectory()) downloadDirs.push(d) } catch {}
  }
  try {
    try { await page.call("Page.enable") } catch {}
    const pathAttempts = [destDir]
    if (process.platform === "win32") {
      const fwd = destDir.replace(/\\/g, "/")
      if (fwd !== destDir) pathAttempts.push(fwd)
    }
    let setOk = false
    let lastErr
    for (const downloadPath of pathAttempts) {
      try {
        await page.call("Browser.setDownloadBehavior", { behavior: "allow", downloadPath, eventsEnabled: true })
        setOk = true
        break
      } catch (e) { lastErr = e }
    }
    if (!setOk) log(`官方下载无法设置保存目录：${lastErr?.message ?? lastErr}，将同时查看系统下载文件夹`)
    try { await page.call("Page.setDownloadBehavior", { behavior: "allow", downloadPath: pathAttempts[0], eventsEnabled: true }) } catch {}

    const count = await page.eval(`(() => {
      const msgs = [...document.querySelectorAll("[data-testid=receive_message]")].slice(${Number(skipMessages) || 0})
      let n = 0
      for (const el of msgs) {
        for (const v of el.querySelectorAll("img, video")) {
          const r = v.getBoundingClientRect()
          if (Math.min(r.width, r.height) >= 80) n++
        }
      }
      return n
    })()`)
    if (!count) return []

    for (let i = 0; i < count; i++) {
      const tile = await page.eval(`(() => {
        const msgs = [...document.querySelectorAll("[data-testid=receive_message]")].slice(${Number(skipMessages) || 0})
        const tiles = []
        for (const el of msgs) {
          for (const v of el.querySelectorAll("img, video")) {
            const r = v.getBoundingClientRect()
            if (Math.min(r.width, r.height) >= 80) tiles.push(v)
          }
        }
        const v = tiles[${i}]
        if (!v) return null
        v.scrollIntoView({ block: "center", inline: "nearest" })
        const r = v.getBoundingClientRect()
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      })()`)
      if (!tile) continue
      await page.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: tile.x, y: tile.y })
      await sleep(400)
      const btn = await page.eval(`(() => {
        const el = document.querySelector('[data-testid="edit_image_hover_tag_download_btn"]')
        if (!el) return null
        const r = el.getBoundingClientRect()
        if (r.width < 2 || r.height < 2) return null
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      })()`)
      if (!btn) {
        log(`官方下载按钮未出现，跳过第 ${i + 1} 个素材`)
        continue
      }
      const seen = new Set(downloads.map((d) => d.guid).filter(Boolean))
      const beforeDest = new Set(fs.readdirSync(destDir))
      await clickAt(page, btn.x, btn.y)
      let file = ""
      const tries = process.platform === "win32" ? 120 : 40
      for (let t = 0; t < tries && !file; t++) {
        await sleep(250)
        const d = downloads.find((x) => x.guid && !seen.has(x.guid) && /complete/i.test(x.state || ""))
        if (d) {
          file = existingPath(d.filePath || d.file_path || "")
          if (!file && d.suggestedFilename) {
            for (const dir of downloadDirs) {
              file = existingPath(path.join(dir, d.suggestedFilename))
              if (file) break
            }
          }
        }
        if (!file) {
          const added = fs.readdirSync(destDir).filter((n) => !beforeDest.has(n) && !isTempDownload(n))
          if (added.length) file = existingPath(path.join(destDir, added[added.length - 1]))
        }
      }
      if (file && fs.existsSync(file)) {
        out.push({ path: file, type: typeOf(file), source: "official" })
        log(`官方下载 ${path.basename(file)}`)
      } else {
        log(`官方下载第 ${i + 1} 个素材超时，将回退预览地址`)
      }
    }
    return out
  } finally {
    listening = false
    try { await page.call("Browser.setDownloadBehavior", { behavior: "default", eventsEnabled: false }) } catch {}
    try { await page.call("Page.setDownloadBehavior", { behavior: "default" }) } catch {}
  }
}

export async function preferOfficialOutputs(page, cdnFiles, { destDir, skipMessages = 0, log = () => {}, reattach } = {}) {
  try {
    let official = []
    try {
      official = await harvestOfficialDownloads(page, { destDir, skipMessages, log })
    } catch (e) {
      if (reattach && /closed|connection|No target|context|Cannot find/i.test(String(e?.message ?? e))) {
        const next = await reattach()
        if (next) official = await harvestOfficialDownloads(next, { destDir, skipMessages, log })
        else throw e
      } else {
        throw e
      }
    }
    if (!official.length) return cdnFiles
    const merged = mergeOfficialOutputs(cdnFiles, official)
    log(`改用官方下载 ${official.length} 个文件（对话预览地址可能仍有可见水印）`)
    return merged
  } catch (e) {
    log(`官方下载失败，回退预览地址：${e?.message ?? e}`)
    return cdnFiles
  }
}
