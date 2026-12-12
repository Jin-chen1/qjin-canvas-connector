// 从豆包工作本机工作区读取用户已安装技能，供画布 skills/sync 上报。
import fs from "node:fs"
import path from "node:path"

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/

export function unquote(value) {
  const text = String(value ?? "").trim()
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1).replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\")
  }
  return text
}

export function parseFrontmatter(text) {
  const src = String(text ?? "")
  const match = FRONTMATTER.exec(src)
  if (!match) return { name: "", description: "", body: src, raw: {} }
  const raw = {}
  let current = null
  let multiline = null
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (field && !/^\s/.test(line)) {
      current = field[1]
      const rest = field[2]
      if (rest === "|" || rest === ">" || rest === "|-" || rest === ">-") {
        multiline = []
        raw[current] = ""
      } else {
        multiline = null
        raw[current] = unquote(rest)
      }
      continue
    }
    if (multiline && current) {
      multiline.push(line.replace(/^\s{1,2}/, ""))
      raw[current] = multiline.join("\n").trim()
    }
  }
  return {
    name: String(raw.name || "").trim(),
    description: String(raw.description || "").trim(),
    body: src.slice(match[0].length).trim(),
    raw,
  }
}

export function userSkillsDir(dataDir) {
  return path.join(dataDir, "profile/Default/.doubaowork/agent_mode/workspace/.user_skills")
}

export function displayName(externalId, parsed) {
  if (externalId === "viral-video-oneclick") return "一键复刻爆款视频"
  const title = String(parsed?.body || "").match(/^#\s+(.+)$/m)
  if (title?.[1]) return title[1].trim()
  return parsed?.name || externalId
}

// 只有这些豆包技能会出现在画布技能面板里。画布内置的「全能参考」「首尾帧」不走同步。
export const CANVAS_SKILL_IDS = new Set(["viral-video-oneclick"])

export function skillMeta(externalId) {
  if (externalId === "viral-video-oneclick") {
    return {
      model: "seedance-2.5",
      ratio: "9:16",
      duration: 30,
      slots: ["referenceVideo", "referenceImage"],
      supportsOverrides: true,
    }
  }
  return undefined
}

export function listUserSkills(dataDir) {
  const root = userSkillsDir(dataDir)
  if (!fs.existsSync(root)) return []
  const skills = []
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue
    const file = path.join(root, entry.name, "SKILL.md")
    if (!fs.existsSync(file)) continue
    const parsed = parseFrontmatter(fs.readFileSync(file, "utf8"))
    const externalId = parsed.name || entry.name
    if (!CANVAS_SKILL_IDS.has(externalId)) continue
    const item = {
      externalId,
      name: displayName(externalId, parsed),
    }
    if (parsed.description) item.description = parsed.description.slice(0, 2000)
    const meta = skillMeta(externalId)
    if (meta) item.meta = meta
    skills.push(item)
  }
  skills.sort((a, b) => a.name.localeCompare(b.name, "zh"))
  return skills
}
