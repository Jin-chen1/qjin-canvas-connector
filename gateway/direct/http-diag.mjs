// HTTP failure text for the unpacked direct worker. This file cannot import
// desktop/logger.mjs: the worker runs from app.asar.unpacked, and that logger
// stays inside the asar. settleDirectRun scrubs stderr again before storage.

export const HTTP_BODY_PREVIEW_LIMIT = 2048

const UPSTREAM_ID_HEADERS = [
  'x-tt-logid',
  'x-tt-trace-id',
  'x-request-id',
  'request-id',
  'x-log-id',
  'x-logid',
  'logid',
  'x-bd-logid',
  'trace-id',
  'x-trace-id',
]

export function stageForPath(path) {
  const clean = pathOnly(path).toLowerCase()
  if (clean.includes('/tool/exec')) return 'tool/exec'
  if (clean.includes('/doc/create')) return 'doc/create'
  if (clean.includes('/doc/get')) return 'doc/get'
  if (clean.includes('/doc/actions')) return 'doc/actions'
  if (clean.includes('/passport/account/info') || clean.includes('/alice/user/launch')) return 'session ready'
  if (clean.includes('brief_list') || clean.includes('action_bar')) return 'login model check'
  if (clean.includes('/prepare_upload')) return 'prepare upload'
  if (clean.includes('/resource/register')) return 'resource register'
  if (clean.includes('/resource/delete')) return 'resource delete'
  if (clean.includes('/chat/completion')) return 'chat'
  const parts = pathOnly(path).split('/').filter(Boolean)
  return parts.slice(-2).join('/') || 'session request'
}

export function pathOnly(value) {
  const text = String(value || '').trim()
  if (!text) return ''
  if (text.startsWith('http://') || text.startsWith('https://')) {
    try { return new URL(text).pathname } catch { return '' }
  }
  return text.split('?')[0].split('#')[0]
}

function headerValue(headers, name) {
  if (!headers) return ''
  if (typeof headers.get === 'function') {
    const value = headers.get(name)
    return value == null ? '' : String(value)
  }
  const found = Object.keys(headers).find(key => key.toLowerCase() === name.toLowerCase())
  return found == null ? '' : String(headers[found] ?? '')
}

export function upstreamRequestIds(headers) {
  const parts = []
  for (const name of UPSTREAM_ID_HEADERS) {
    const value = headerValue(headers, name).trim()
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(value)) continue
    parts.push(`${name}=${value}`)
  }
  return parts.length ? `上游：${parts.join(' ')}` : ''
}

export function previewBody(body) {
  let text = String(body ?? '')
  text = text.replace(/\b(?:set-cookie|cookie)\s*:\s*[^\r\n]*/gi, 'cookie: [redacted]')
  text = text.replace(/\bauthorization\s*:\s*[^\r\n]*/gi, 'authorization: [redacted]')
  text = text.replace(/("(?:apiKey|token|authorization|license|password|cookie|cookies|sessionid|sessionid_ss|encrypted_key|app_bound_encrypted_key)"\s*:\s*")([^"]*)(")/gi, '$1[redacted]$3')
  text = text.replace(/("value"\s*:\s*")([^"]{13,})(")/g, '$1[redacted]$3')
  text = text.replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
  text = text.replace(/\b((?:sessionid(?:_ss)?|sid_tt|uid_tt|passport_csrf_token|access_token|refresh_token|password)\s*=\s*)[^\s;&]+/gi, '$1[redacted]')
  text = text.replace(/\b[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{20,}\b/g, '[redacted]')
  text = text.replace(/[A-Za-z0-9+/]{80,}={0,2}/g, '[redacted-base64]')
  text = text.replace(/((?:password|passwd|safe storage password)\s*[:=]\s*)\S+/gi, '$1[redacted]')
  text = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (text.length > HTTP_BODY_PREVIEW_LIMIT) text = text.slice(0, HTTP_BODY_PREVIEW_LIMIT) + '…（已截断）'
  return text
}

function doubaoFieldSummary(parsed) {
  const source = Array.isArray(parsed) ? {} : parsed
  const nested = source.error && typeof source.error === 'object' ? source.error : {}
  const data = source.data && typeof source.data === 'object' && !Array.isArray(source.data) ? source.data : {}
  const code = source.code ?? source.error_code ?? nested.code ?? data.error_code
  const message = source.message || source.msg || source.error_msg || nested.message || data.message || data.error_msg || ''
  const codeText = code === undefined || code === null || code === '' ? '（无）' : String(code)
  const messageText = message ? previewBody(String(message)).replace(/…（已截断）$/, '').slice(0, 500) : '（无）'
  return `豆包 code=${codeText} message=${messageText}`
}

export function formatHttpDetail({ status, contentType, body, headers, stage, method, path, notJson = false } = {}) {
  const code = Number(status)
  const known = Number.isFinite(code)
  const statusText = known ? String(code) : 'unknown'
  const type = String(contentType || '').replace(/\s+/g, ' ').trim() || 'unknown'
  const raw = String(body ?? '')
  const empty = !raw.replace(/[\u0000-\u001f\u007f\s]+/g, '')
  let parsed
  let parsedOk = false
  if (!empty) {
    try {
      parsed = JSON.parse(raw)
      parsedOk = true
    } catch {
      parsedOk = false
    }
  }
  const jsonObject = parsedOk && !!parsed && typeof parsed === 'object'
  let httpLead = `HTTP ${statusText}`
  if (parsedOk && !jsonObject) httpLead = `HTTP ${statusText} 正文不是 JSON 对象`
  else if (!jsonObject && (notJson || empty || !parsedOk)) {
    httpLead = known && code >= 200 && code < 300
      ? `HTTP ${statusText} 但正文不是 JSON`
      : `豆包响应不是 JSON。HTTP ${statusText}`
  }
  const bits = [httpLead]
  if (stage) bits.push(`阶段：${stage}`)
  if (method) bits.push(`方法：${method}`)
  const shownPath = pathOnly(path)
  if (shownPath) bits.push(`路径：${shownPath}`)
  bits.push(`content-type: ${type}`)
  bits.push(upstreamRequestIds(headers) || '上游：（无）')
  if (jsonObject) bits.push(doubaoFieldSummary(parsed))
  bits.push(`正文：${empty ? '（空）' : previewBody(raw)}`)
  return bits.join(' ')
}

export function formatCanvasFailure(canvasCall, reason, http = {}) {
  const fullPath = http.path || `/creativity/canvas_workspace${String(canvasCall).startsWith('/') ? canvasCall : `/${canvasCall}`}`
  const detail = formatHttpDetail({
    ...http,
    path: fullPath,
    stage: http.stage || stageForPath(fullPath),
    method: http.method || 'POST',
    notJson: reason === 'invalid JSON',
  })
  if (reason === 'invalid JSON') return `Doubao canvas rejected ${canvasCall} (invalid JSON)：${detail}`
  return `Doubao canvas rejected ${canvasCall} (${reason}) ${detail}`
}

export function formatLocalCheck(stage, message, { method = '', path = '' } = {}) {
  const bits = [`阶段：${stage}`]
  if (method) bits.push(`方法：${method}`)
  const shownPath = pathOnly(path)
  if (shownPath) bits.push(`路径：${shownPath}`)
  return `${message} ${bits.join(' ')}`
}

function firstFailureText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function officialTaskIdText(value) {
  const text = String(value ?? '').trim()
  return /^[1-9]\d{0,29}$/.test(text) ? text : ''
}

function creationTaskIdText(value) {
  const text = String(value ?? '').trim()
  return /^cgt-[0-9]{14}-[A-Za-z0-9]+$/.test(text) ? text : ''
}

export function imageDimensions(bytes, type = '') {
  if (!bytes || bytes.length < 10) return null
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  const kind = String(type || '').toLowerCase()
  try {
    if (kind === 'jpeg' || kind === 'jpg' || (buf[0] === 0xff && buf[1] === 0xd8)) {
      let i = 2
      while (i < buf.length - 8) {
        if (buf[i] !== 0xff) { i += 1; continue }
        const marker = buf[i + 1]
        if (marker === 0xd8 || marker === 0xd9) { i += 2; continue }
        if (marker === 0x00) { i += 1; continue }
        const seglen = buf.readUInt16BE(i + 2)
        if (marker >= 0xc0 && marker <= 0xc2 && seglen >= 7) {
          return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) }
        }
        i += 2 + seglen
      }
      return null
    }
    if (kind === 'png' || (buf[0] === 0x89 && buf.subarray(1, 4).toString() === 'PNG')) {
      if (buf.length < 24 || buf.subarray(12, 16).toString() !== 'IHDR') return null
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    }
    if (kind === 'webp' || (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP')) {
      const fourcc = buf.subarray(12, 16).toString()
      if (fourcc === 'VP8X' && buf.length >= 30) {
        const width = 1 + buf[24] + (buf[25] << 8) + ((buf[26] & 0xff) << 16)
        const height = 1 + buf[27] + (buf[28] << 8) + ((buf[29] & 0xff) << 16)
        return { width, height }
      }
      if (fourcc === 'VP8L' && buf.length >= 25) {
        const bits = buf.readUInt32LE(21)
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
      }
    }
  } catch {
    return null
  }
  return null
}

export function describeReferenceDataUrl(dataUrl) {
  const match = /^data:(image|video)\/(jpeg|png|webp|mp4);base64,([A-Za-z0-9+/]+={0,2})$/.exec(String(dataUrl || ''))
  if (!match) return { kind: 'unknown', type: 'unknown', bytes: 0 }
  const bytes = Buffer.from(match[3], 'base64')
  const info = { kind: match[1], type: match[2], bytes: bytes.length }
  const dim = match[1] === 'image' ? imageDimensions(bytes, match[2]) : null
  if (dim?.width && dim?.height) {
    info.width = dim.width
    info.height = dim.height
  }
  return info
}

function formatReferenceList(list) {
  if (!Array.isArray(list)) return ''
  if (!list.length) return '参考：0个'
  const parts = list.map((item) => {
    const kind = String(item?.kind || 'unknown')
    const type = String(item?.type || 'unknown')
    const label = kind === 'unknown' && type === 'unknown' ? 'unknown' : `${kind}/${type}`
    const size = Number.isFinite(Number(item?.bytes)) ? `${Number(item.bytes)}B` : ''
    const dim = Number.isFinite(Number(item?.width)) && Number.isFinite(Number(item?.height))
      ? `${Number(item.width)}x${Number(item.height)}`
      : ''
    return [label, size, dim].filter(Boolean).join(' ')
  })
  return `参考：${list.length}个（${parts.join('；')}）`
}

function collectOfficialText(value, acc = [], depth = 0) {
  if (acc.length > 40 || depth > 6) return acc
  if (typeof value === 'string') {
    const text = value.trim()
    if (text) acc.push(text)
    return acc
  }
  if (Array.isArray(value)) {
    for (const item of value) collectOfficialText(item, acc, depth + 1)
    return acc
  }
  if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      if (/(token|cookie|authorization|password|secret|session|license|api[_-]?key)/i.test(key)) continue
      collectOfficialText(nested, acc, depth + 1)
    }
  }
  return acc
}

function hasOfficialFailureDiag(extras = {}) {
  return [
    'officialStatus', 'assetStatus', 'model', 'seconds', 'duration', 'ratio', 'resolution',
    'references', 'toolExecEmpty200', 'pageContext', 'elapsedMs', 'promptLength',
    'officialItem', 'officialText', 'pageErrorText',
  ].some((key) => extras[key] !== undefined)
}

export function officialFailureDiagParts(info, extras = {}) {
  if (!hasOfficialFailureDiag(extras)) return []
  const parts = []
  const status = extras.officialStatus ?? extras.assetStatus ?? info?.status ?? info?.task_status
  if (status !== undefined && status !== null && String(status) !== '') {
    parts.push(`官方素材状态：${String(status).slice(0, 40)}`)
  }
  if (extras.model) parts.push(`模型：${String(extras.model).slice(0, 80)}`)
  const seconds = extras.seconds ?? extras.duration
  if (seconds !== undefined && seconds !== null && seconds !== '') parts.push(`时长：${seconds}s`)
  if (extras.ratio) parts.push(`比例：${String(extras.ratio).slice(0, 16)}`)
  if (extras.resolution) parts.push(`分辨率：${String(extras.resolution).slice(0, 16)}`)
  const refs = formatReferenceList(extras.references)
  if (refs) parts.push(refs)
  if (extras.toolExecEmpty200 === true) {
    const page = extras.pageContext && typeof extras.pageContext === 'object' ? extras.pageContext : {}
    const bits = ['提交路径：/tool/exec 空200后页面上下文']
    if (page.via && /^[A-Za-z0-9_-]{1,40}$/.test(String(page.via))) bits.push(`via=${page.via}`)
    if (page.port != null && /^\d{1,5}$/.test(String(page.port))) bits.push(`port=${page.port}`)
    if (page.attempt != null && /^\d{1,4}$/.test(String(page.attempt))) bits.push(`attempt=${page.attempt}`)
    parts.push(bits.join(' '))
  } else if (extras.toolExecEmpty200 === false) {
    parts.push('提交路径：/tool/exec 直接成功')
  }
  const elapsed = Number(extras.elapsedMs)
  if (Number.isFinite(elapsed) && elapsed >= 0) {
    const shown = elapsed < 10_000
      ? String(Math.round(elapsed / 100) / 10).replace(/\.0$/, '')
      : String(Math.round(elapsed / 1000))
    parts.push(`提交后${shown}s官方失败`)
  }
  if (Number.isFinite(Number(extras.promptLength))) {
    parts.push(`提示词：${Number(extras.promptLength)}字`)
  }
  const texts = [
    ...collectOfficialText(info),
    ...collectOfficialText(extras.officialItem),
    extras.officialText,
    extras.pageErrorText,
  ].filter((value) => typeof value === 'string' && value.trim())
  const related = []
  for (const text of texts) {
    if (!String(text).includes('视频添加失败')) continue
    const cleaned = previewBody(String(text).replace(/https?:\/\/[^\s<>"']+/gi, '[链接已隐藏]')).slice(0, 200)
    if (cleaned && !related.includes(cleaned)) related.push(cleaned)
  }
  if (related.length) parts.push(`官方或页面附加文本：${related.join('；')}`)
  else parts.push('官方回写未见「视频添加失败」')
  return parts
}

// Official generation already failed. Do not describe the successful doc/get poll as the failing stage.
export function formatVideoTaskFailure(info, extras = {}) {
  const code = /^\d{1,16}$/.test(String(info?.code)) ? String(info.code) : 'unknown'
  const rawMessage = firstFailureText(info?.message, info?.msg, info?.error_msg, info?.error_message)
  const reason = rawMessage
    ? previewBody(rawMessage.replace(/https?:\/\/[^\s<>"']+/gi, '[链接已隐藏]')).slice(0, 360)
    : ''
  const parts = [reason ? `豆包官方生成失败（code ${code}）：${reason}` : `豆包官方生成失败（code ${code}）`]
  if (!reason) parts.push('官方未给出失败原因')
  const officialId = officialTaskIdText(extras.officialTaskId ?? extras.official_task_id)
  const creationId = creationTaskIdText(
    extras.creationTaskId ?? extras.creation_task_id ?? info?.creation_task_id,
  )
  if (officialId) parts.push(`官方单号：${officialId}`)
  if (creationId) parts.push(`内容生成号：${creationId}`)
  const subcode = [info?.sub_code, info?.subcode, info?.error_code]
    .map(value => String(value ?? '')).find(value => /^\d{1,16}$/.test(value) && value !== code)
  if (subcode) parts.push(`官方子错误码：${subcode}`)
  for (const [label, ids] of [['提交回执', extras.submitUpstreamIds], ['失败回执', extras.pollUpstreamIds]]) {
    if (typeof ids === 'string' && /^上游：(?:[a-z-]+=[A-Za-z0-9_.:-]{1,128})(?: [a-z-]+=[A-Za-z0-9_.:-]{1,128})*$/.test(ids)) {
      parts.push(label + ids)
    }
  }
  parts.push(...officialFailureDiagParts(info, extras))
  return `${parts.join('。')}。`
}
