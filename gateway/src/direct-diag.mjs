import {redact} from '../../desktop/logger.mjs'

export const DIRECT_STDERR_LIMIT = 24000

export function scrubDirectOutput(text) {
  return redact(String(text ?? ''))
}

export function chosenProfileNote(stderr) {
  const lines = String(stderr || '').split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('BEAN_PROFILE_CHOSEN '))
  return lines.length ? lines[lines.length - 1].slice('BEAN_PROFILE_CHOSEN '.length).trim() : ''
}

const DISCOVERY_LINE = /^(?:豆包工作配置发现：|没有候选路径。|候选\s|(?:来源|钥匙串\/密钥|密钥检查|结果|原因|系统错误):|选用配置:|BEAN_PROFILE_CHOSEN(?:\s|$)|没有可用的豆包工作配置|读取豆包桌面登录失败：)/

export function isProfileDiscoveryLine(line) {
  return DISCOVERY_LINE.test(String(line || '').trim())
}

function isRedactionArtifact(line) {
  const text = String(line || '').trim()
  if (!text || text.startsWith('base64.b64decode(') || text === '[redacted]' || text === '[redacted-base64]' || text === '[redacted-env]' || text.startsWith('[redacted')) return true
  return /^(?:password|passwd|safe storage password|authorization|cookie|set-cookie)\s*[:=]/i.test(text)
}

// Successful profile discovery is useful in the run log, but it must not be the task error.
// A later canvas or session failure is kept; a discovery-only failure keeps the report.
export function shapeDirectFailure(text, fallback = '') {
  const clean = String(text || '').trim()
  if (!clean) return fallback
  const lines = clean.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const permission = lines.find(line => /^(?:读取豆包桌面登录失败：)?Windows 登录验证受阻：/.test(line))
  if (permission) return permission.replace(/^读取豆包桌面登录失败：/, '')
  const failures = lines.filter(line => !isProfileDiscoveryLine(line) && !isRedactionArtifact(line))
  return failures.length ? failures.join('\n') : clean
}

export function settleDirectRun({code, stderr, log = () => {}, fallback = '聊天直连中断，未自动重试'}) {
  const clean = scrubDirectOutput(stderr).slice(-DIRECT_STDERR_LIMIT)
  const chosen = chosenProfileNote(clean)
  if (chosen) log('已选用豆包工作配置 ' + chosen)
  if (code === 0) return {ok: true, error: ''}
  return {ok: false, error: shapeDirectFailure(clean, fallback) || fallback}
}
