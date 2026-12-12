// 画布任务分类、技能提示词、素材整理与成片挑选（纯函数，便于单测）。
import fs from "node:fs"
import path from "node:path"
import { extFromMagic } from "./files.mjs"

// 模型分别保留身份；Flash 不得回退成普通 2.5 或 2.0 Fast。
// 2.5 Flash 的工具枚举须由宿主当前 schema 核对，不能仅凭此映射认定可调用。
export const SEEDANCE_MODEL_CONFIG = {
  "seedance-2.0-fast": { tool: "seedance_2.0_fast", minDuration: 4, maxDuration: 15, resolutions: ["480p", "720p"] },
  "seedance-2.0-mini": { tool: "seedance_2.0_mini", minDuration: 4, maxDuration: 15, resolutions: ["480p", "720p"] },
  "seedance-2.0": { tool: "seedance_2.0", minDuration: 4, maxDuration: 15, resolutions: ["480p", "720p", "1080p"] },
  "seedance-2.5-flash": { tool: "seedance_2.5_flash", minDuration: 4, maxDuration: 30, resolutions: ["480p", "720p"] },
  "seedance-2.5": { tool: "seedance_2.5", minDuration: 4, maxDuration: 30, resolutions: ["480p", "720p", "1080p"] },
}

export const SEEDANCE_MODELS = Object.fromEntries(
  Object.entries(SEEDANCE_MODEL_CONFIG).map(([id, config]) => [id, config.tool]),
)

const SEEDANCE_ALIASES = {
  "seedance-25-flash": "seedance-2.5-flash",
  "seedance-v2.5-flash": "seedance-2.5-flash",
  "doubao-seedance-2-5-flash-261115": "seedance-2.5-flash",
  "seedance-20-fast": "seedance-2.0-fast",
  "seedance-20-mini": "seedance-2.0-mini",
  "seedance-20": "seedance-2.0",
  "seedance-20-vip": "seedance-2.0",
  "seedance-2.0-std": "seedance-2.0",
  "seedance-25": "seedance-2.5",
  "seedance-25-sample": "seedance-2.5",
  "seedance-v2.0": "seedance-2.0-fast",
  "seedance-v2.0-std": "seedance-2.0",
  "seedance-v2.0-mini": "seedance-2.0-mini",
  "seedance-v2.5": "seedance-2.5",
}

export function normalizeSeedance(model) {
  const hyphen = String(model || "seedance-2.5").trim().toLowerCase().replaceAll("_", "-")
  const id = SEEDANCE_MODEL_CONFIG[hyphen]
    ? hyphen
    : SEEDANCE_ALIASES[hyphen]
      ?? (/2[.\-]?5|seedance-25/.test(hyphen) && hyphen.includes("flash")
        ? "seedance-2.5-flash"
        : hyphen.endsWith("-mini") || hyphen.includes("mini")
        ? "seedance-2.0-mini"
        : hyphen.endsWith("-fast") || hyphen.includes("fast")
          ? "seedance-2.0-fast"
          : /2\.5|seedance-25/.test(hyphen)
            ? "seedance-2.5"
            : /2\.0|seedance-20/.test(hyphen)
              ? "seedance-2.0"
              : "seedance-2.5")
  return { id, tool: SEEDANCE_MODEL_CONFIG[id].tool }
}

export function seedanceLimits(model) {
  const { id } = normalizeSeedance(model)
  return { id, ...SEEDANCE_MODEL_CONFIG[id] }
}

export function clampSeedanceDuration(model, duration) {
  const { minDuration, maxDuration } = seedanceLimits(model)
  const value = Math.round(Number(duration))
  if (!Number.isFinite(value) || value <= 0) return maxDuration
  return Math.min(maxDuration, Math.max(minDuration, value))
}

export function clampSeedanceResolution(model, resolution) {
  const { resolutions } = seedanceLimits(model)
  const raw = String(resolution || "720p").trim().toLowerCase()
  if (resolutions.includes(raw)) return raw
  return resolutions.includes("720p") ? "720p" : resolutions[0]
}

export function collectVideos(task) {
  const out = []
  const seen = new Set()
  const add = (url, type = "video") => {
    const href = String(url || "").trim()
    if (!href || seen.has(href)) return
    seen.add(href)
    out.push({ type, url: href })
  }
  for (const url of task?.videoReferenceUrls || []) add(url)
  for (const asset of task?.referenceAssets || []) {
    if (asset?.type === "video") add(asset.url, "video")
  }
  return out
}

export function collectImages(task) {
  const out = []
  const seen = new Set()
  const add = (url) => {
    const href = String(url || "").trim()
    if (!href || seen.has(href)) return
    seen.add(href)
    out.push({ type: "image", url: href })
  }
  for (const asset of task?.referenceAssets || []) {
    if (asset?.type === "image") add(asset.url)
  }
  if (task?.referenceImageUrl) add(task.referenceImageUrl)
  for (const url of task?.referenceImages || []) add(url)
  return out
}

export function isSkillTask(task) {
  if (task?.skillId) return true
  const videos = collectVideos(task)
  const images = collectImages(task)
  if (videos.length && images.length) return true
  const prompt = String(task?.prompt || "")
  if (/(逐镜头复刻参考视频|viral-video-oneclick|一键复刻爆款|爆款视频一键生成)/.test(prompt) && (videos.length || images.length)) {
    return true
  }
  return false
}

export function skillIdOf(task) {
  return String(task?.skillId || "viral-video-oneclick")
}

function flashConstraint(model) {
  if (normalizeSeedance(model).id !== "seedance-2.5-flash") return ""
  return "指定型号为 Seedance 2.5 flash。调用前核对当前视频工具 schema 的真实 model_version 枚举；只有明确支持该型号才执行。seedance_2.5_flash 是请求的型号标识，不是工具可用性的证明。若该型号不可用，直接报告不支持并停止；禁止改用普通 2.5、2.0 Fast 或其他型号。"
}

export function buildSkillPrompt({
  skillId = "viral-video-oneclick",
  skillName = "一键复刻爆款视频",
  model,
  ratio,
  duration,
  resolution,
  dialogueText,
} = {}) {
  const mapped = normalizeSeedance(model)
  const seconds = clampSeedanceDuration(model, duration)
  const aspect = ratio || "9:16"
  const res = clampSeedanceResolution(model, resolution)
  const dialogue = String(dialogueText || "").trim()
  const dialogueBlock = dialogue
    ? `用户另外给了一段口播台词，仅作对照，仍须先转写参考视频台词；转写成功后以转写原文为准，不要概括或改写。用户提供的台词如下：\n${dialogue}\n`
    : "本次未提供现成台词。必须先转写参考视频的全部台词，再把与本次时长匹配的一段连续原文嵌入提示词。不要向我追问台词，也不要自行编造。\n"

  return [
    `请立即使用已安装技能「${skillName}」（${skillId}）执行，不要向我确认参数，不要展示确认信息，直接开始。`,
    "",
    "我已附上必要素材：",
    "1. 参考视频文件（画面蓝本）",
    "2. 商品参考图（只用于替换商品外观，不用于人物或背景）",
    "",
    "请严格按该技能的流程执行：",
    "- 先逐字转写参考视频台词（必须用视频语音转写能力，禁止让视频模型凭听觉自行复述）",
    "- 再套用技能固定提示词模板生成",
    "- 成片后再转写回比；不合格按技能规则重试一次",
    "- 单条模式，不要分段完整台词",
    "- 全程无需向我追问或等待确认，最后直接交付成片视频文件",
    "",
    "本次必须使用以下画布参数，并覆盖技能文档里写死的默认模型/比例/时长（禁止改回默认值）：",
    `- 模型：${mapped.tool}（即 ${mapped.id}）。必须使用该模型，禁止改用其他 Seedance 版本`,
    flashConstraint(model),
    `- 比例：${aspect}`,
    `- 时长：${seconds} 秒`,
    `- 分辨率：${res}`,
    "",
    `台词容量按本次时长估算（约每秒 5–6 字），只取与 ${seconds} 秒匹配的一段连续原文，禁止把超量台词加速硬压进去。`,
    dialogueBlock,
    "完成后请给出成片视频文件。",
  ].join("\n")
}

export function buildRegularPrompt(task) {
  const mapped = normalizeSeedance(task?.model)
  const prompt = String(task?.prompt || "").trim() || "根据参考素材生成视频。"
  const seconds = clampSeedanceDuration(task?.model, task?.duration ?? 5)
  const aspect = task?.ratio || "16:9"
  const res = clampSeedanceResolution(task?.model, task?.resolution)
  return `${prompt}\n\n请用 ${mapped.tool} 生成，时长 ${seconds} 秒，比例 ${aspect}，分辨率 ${res}。必须使用该模型，禁止改用其他 Seedance 版本。${flashConstraint(task?.model)}直接生成并交付成片，不要向我确认。`
}

function isLocalVideoFile(file) {
  if (file?.error || !file?.path || !fs.existsSync(file.path)) return false
  try {
    const fd = fs.openSync(file.path, "r")
    const buf = Buffer.alloc(32)
    const n = fs.readSync(fd, buf, 0, 32, 0)
    fs.closeSync(fd)
    return /\.(mp4|mov|webm)$/i.test(extFromMagic(buf.subarray(0, n)))
  } catch {
    return false
  }
}

export function pickResultVideo(files) {
  const videos = (files || []).filter(isLocalVideoFile)
  const official = videos.filter((file) => file.source === "official")
  return (official.at(-1) || videos.at(-1))?.path || null
}

export function workerDir(dataDir) {
  return path.join(dataDir, "canvas-worker")
}
