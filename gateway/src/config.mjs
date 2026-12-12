// 配置：数据目录、端口、并发上限、默认模型/模式。
// 数据目录和 magpie 完全分开：~/Library/Application Support/doubao-gateway
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { APPS, findBinary, MODELS } from "../lib/doubao.mjs"

export function dataDir(platform = process.platform, home = os.homedir()) {
  if (process.env.DOUBAO_GATEWAY_HOME) return process.env.DOUBAO_GATEWAY_HOME
  if (platform === "darwin") return path.posix.join(home, "Library", "Application Support", "doubao-gateway")
  if (platform === "win32") return path.win32.join(process.env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local"), "doubao-gateway")
  return path.join(process.env.XDG_DATA_HOME || path.join(home, ".local", "share"), "doubao-gateway")
}

const DEFAULTS = {
  port: 43500, // 本地 API 端口
  host: "127.0.0.1", // 只监听本机
  apiKey: "", // 留空 = 不校验；填了以后调用方要带 Authorization: Bearer <apiKey>
  maxWindows: 8, // 并发上限（同时开的聊天窗口数）
  warmWindows: 8, // 启动时预先开好的窗口数（开满可以省掉临时开窗的几秒）
  defaultModel: "auto", // 自动
  defaultMode: "cloud", // cloud = 云电脑，local = 本地电脑
  idleTimeoutMs: 180000, // 回复 3 分钟没动静算超时
  totalTimeoutMs: 900000, // 单个任务最长 15 分钟
  captureSSE: true, // 保存最近的豆包原始数据流和请求样本，排查问题用
  app: "", // 豆包工作程序路径，留空自动找
}

// load 读 config.json（没有就写一份默认的），环境变量优先。
export function load() {
  const dir = dataDir()
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, "config.json")
  let saved = {}
  try { saved = JSON.parse(fs.readFileSync(file, "utf8")) } catch {}
  // 升级旧配置：v0.1/v0.2 默认只预开 2 个窗口，现在默认开满
  if (fs.existsSync(file) && !saved.configVersion) {
    if (saved.warmWindows === 2) saved.warmWindows = DEFAULTS.warmWindows
    saved.configVersion = 2
    fs.writeFileSync(file, JSON.stringify({ ...DEFAULTS, ...saved }, null, 2))
  }
  const cfg = { ...DEFAULTS, ...saved }
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ ...DEFAULTS, configVersion: 2 }, null, 2))
  if (process.env.DOUBAO_GATEWAY_PORT) cfg.port = Number(process.env.DOUBAO_GATEWAY_PORT)
  if (process.env.DOUBAO_GATEWAY_KEY) cfg.apiKey = process.env.DOUBAO_GATEWAY_KEY
  if (process.env.DOUBAO_WORK_APP) cfg.app = process.env.DOUBAO_WORK_APP
  cfg.maxWindows = Math.max(1, Number(cfg.maxWindows) || 8)
  cfg.warmWindows = Math.min(cfg.maxWindows, Math.max(1, Number(cfg.warmWindows) || 1))
  cfg.dataDir = dir
  cfg.configFile = file
  return cfg
}

// modelTable 给设置页用：优先读本机缓存的豆包模型菜单，没有就用内置名单。
export function modelTable(dir = dataDir()) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(dir, "models.json"), "utf8"))
    if (d?.models && typeof d.models === "object") return { ...MODELS, ...d.models }
  } catch {}
  return { ...MODELS }
}

// findApp 找豆包工作（优先）或豆包。
export function findApp(cfg, platform = process.platform) {
  if (cfg.app) {
    const app = /doubaowork/i.test(cfg.app) ? APPS[0] : APPS[1]
    return { app, binary: cfg.app }
  }
  for (const app of APPS) {
    const bin = findBinary(app, platform)
    if (bin) return { app, binary: bin }
  }
  return { app: APPS[0], binary: "" }
}

export const chatUrlOf = (app) => (app === APPS[0] ? "doubaowork://doubaowork-chat/chat" : "doubao://doubao-chat/chat")
