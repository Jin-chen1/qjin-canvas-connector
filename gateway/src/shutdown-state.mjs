// Process-level shutdown reason and in-flight video waits, so exported logs can
// say why a wait stopped (user quit, window close, update, crash, signal, API stop).
const REASON_LABELS = {
  'user-quit': '用户退出',
  'window-closed': '窗口关闭',
  'update-restart': '更新重启',
  'uncaught-exception': '崩溃/未捕获异常',
  'unhandled-rejection': '未处理的 Promise 拒绝',
  'signal-exit': '信号退出',
  'api-stop': '接口已停止',
  'license-expired': '授权失效停止接口',
  'login-verify-failed': '登录验证失败停止接口',
  'settings-changed': '修改连接设置停止接口',
  'user-toggle': '用户手动停止接口',
  'canvas-worker-stop': '画布执行器停止并关闭接口',
  'startup-failed': '启动失败停止接口',
  'unknown': '原因未知',
}

let reason = emptyReason()
let updateInstall = null
let waitSeq = 0
const waits = new Map()

function emptyReason() {
  return { code: '', label: '', detail: {}, at: 0 }
}

export function shutdownReasonLabel(code) {
  return REASON_LABELS[code] || REASON_LABELS.unknown
}

export function resetShutdownState() {
  reason = emptyReason()
  updateInstall = null
  waitSeq = 0
  waits.clear()
}

export function clearShutdownReason() {
  reason = emptyReason()
}

export function setShutdownReason(code, detail = {}) {
  const next = String(code || '')
  if (!next) return getShutdownReason()
  if (reason.code && reason.code !== 'unknown') return getShutdownReason()
  reason = {
    code: next,
    label: shutdownReasonLabel(next),
    detail: detail && typeof detail === 'object' ? { ...detail } : { value: detail },
    at: Date.now(),
  }
  return getShutdownReason()
}

export function getShutdownReason() {
  return {
    code: reason.code,
    label: reason.label,
    detail: { ...reason.detail },
    at: reason.at,
  }
}

export function describeShutdownReason(fallback = '未知（日志未记录退出原因）') {
  const current = getShutdownReason()
  if (!current.code) return fallback
  const parts = [`${current.label}（${current.code}）`]
  const signal = current.detail?.signal
  if (signal) parts.push(`signal=${signal}`)
  const message = current.detail?.message
  if (message) parts.push(String(message))
  const version = current.detail?.version
  if (version) parts.push(`version=${version}`)
  return parts.join(' ')
}

export function noteUpdateInstall(info = {}) {
  updateInstall = { at: Date.now(), ...info }
  return updateInstall
}

export function getUpdateInstallNote() {
  return updateInstall ? { ...updateInstall } : null
}

export function registerActiveWait(info = {}) {
  const id = info.id || `wait-${++waitSeq}`
  waits.set(id, {
    id,
    officialTaskId: info.officialTaskId || info.jobId || '',
    jobId: info.jobId || '',
    status: info.status || 'waiting',
    officialStatus: info.officialStatus || '',
    startedAt: info.startedAt || Date.now(),
    recordId: info.recordId || '',
    canvasTaskId: info.canvasTaskId || '',
  })
  return id
}

export function updateActiveWait(id, patch = {}) {
  const current = waits.get(id)
  if (!current) return
  waits.set(id, { ...current, ...patch })
}

export function unregisterActiveWait(id) {
  waits.delete(id)
}

export function listActiveWaits() {
  return [...waits.values()].map((item) => ({ ...item, waitedMs: Math.max(0, Date.now() - item.startedAt) }))
}

export function describeActiveWaits() {
  const items = listActiveWaits()
  if (!items.length) return '进行中的视频等待=0'
  return items.map((item) => {
    const official = item.officialTaskId || item.jobId || '无'
    const status = item.officialStatus || item.status || '未知'
    return `进行中的视频等待 官方单号=${official} 等待状态=${status} 已等待=${item.waitedMs}ms`
  }).join('；')
}

export function formatShutdownSnapshot(trigger = '应用即将退出') {
  const items = listActiveWaits()
  const reasonText = describeShutdownReason()
  const update = getUpdateInstallNote()
  const updateNote = update
    ? ` 近期已打开更新安装包 version=${update.version || '未知'}（${Math.max(0, Date.now() - update.at)}ms 前）`
    : ''
  if (!items.length) return `${trigger}：原因=${reasonText} 进行中的视频等待=0${updateNote}`
  const waitsText = items.map((item) => {
    const official = item.officialTaskId || item.jobId || '无'
    return `官方单号=${official} 等待状态=${item.officialStatus || item.status || '未知'} 已等待=${item.waitedMs}ms`
  }).join('；')
  return `${trigger}：原因=${reasonText} 进行中的视频等待=${items.length} ${waitsText}${updateNote}`
}

export function formatWaitInterrupt({
  officialTaskId = '',
  waitedMs = 0,
  officialStatus = '',
  recordStatus = '',
  closeReason = '',
  lastWaitError = '',
} = {}) {
  const reasonText = closeReason || describeShutdownReason()
  const status = officialStatus || (lastWaitError
    ? `未知（查询中断：${String(lastWaitError).replace(/\s+/g, ' ').slice(0, 180)}）`
    : '未知（尚未拿到查询结果）')
  const record = recordStatus ? ` 本地记录状态=${recordStatus}` : ''
  return `警告：等待视频结果被中断：closed()=true 原因=${reasonText} 官方单号=${officialTaskId || '无'} 已等待=${waitedMs}ms 中断时官方任务状态=${status}${record}`
}
