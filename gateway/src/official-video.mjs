// 豆包官方视频任务号和成片地址。本地 task_ 号、本机播放 URL 不在这里生成。
// 内容生成号是画布轮询里的 asset.gen_task_info.creation_task_id，形如 cgt-YYYYMMDDHHMMSS-xxxxx。
// 它不是本地 id，也不是 canvas_sub_id。对不上就不返回。
const OFFICIAL_ID = /^[1-9]\d{0,29}$/
const CREATION_TASK_ID = /^cgt-[0-9]{14}-[A-Za-z0-9]+$/
const MEDIA_HOSTS = ['doubao.com', 'bytecdn.cn', 'bytecdntp.com', 'bytefcdn.com', 'byteimg.com', 'douyin.com', 'douyinvod.com', 'volccdn.com', 'volces.com', 'ibytedtos.com', 'byteplus.com', 'tos-cn.com']

export function canvasSubIdFromText(text) {
  const match = /"canvas_sub_id"\s*:\s*(?:"([1-9]\d{0,29})"|([1-9]\d{0,29})(?!\d|\.))/.exec(String(text ?? ''))
  return match?.[1] || match?.[2] || ''
}

export function officialTaskId(value, { conversationId = '', localId = '' } = {}) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) value = String(value)
  if (typeof value !== 'string' || !OFFICIAL_ID.test(value)) return ''
  if (conversationId && value === String(conversationId)) return ''
  if (localId && value === String(localId)) return ''
  return value
}

export function officialVideoUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) return ''
  let url
  try { url = new URL(value) } catch { return '' }
  if (url.protocol !== 'https:' || url.username || url.password) return ''
  const host = url.hostname.toLowerCase()
  if (!MEDIA_HOSTS.some((suffix) => host === suffix || host.endsWith('.' + suffix))) return ''
  return url.href
}

export function creationTaskId(value) {
  if (typeof value !== 'string' || !CREATION_TASK_ID.test(value)) return ''
  return value
}

// 只认画布素材上的 gen_task_info.creation_task_id。asset.id 是别的字段，不能拿来当内容生成号。
export function creationTaskIdFromAsset(asset) {
  if (!asset || typeof asset !== 'object') return ''
  return creationTaskId(asset.gen_task_info?.creation_task_id)
}

export function nextCreationTaskId(previous, asset) {
  return creationTaskIdFromAsset(asset) || creationTaskId(previous)
}

export function officialFieldsFromJob(job, url, creation) {
  const official_task_id = officialTaskId(job?.id, { conversationId: job?.conversationId || job?.conversation_id || '' })
  const official_url = officialVideoUrl(url)
  const creation_task_id = creationTaskId(creation) || creationTaskId(job?.creation_task_id)
  const out = {}
  if (official_task_id) out.official_task_id = official_task_id
  if (official_url) out.official_url = official_url
  if (creation_task_id) out.creation_task_id = creation_task_id
  return out
}

export function readWaitOfficial(stdout) {
  const empty = { official_url: '', creation_task_id: '' }
  if (!stdout || !String(stdout).trim()) return empty
  try {
    const parsed = JSON.parse(stdout)
    return {
      official_url: officialVideoUrl(parsed.official_url),
      creation_task_id: creationTaskId(parsed.creation_task_id),
    }
  } catch {
    return empty
  }
}

export function readWaitOfficialUrl(stdout) {
  return readWaitOfficial(stdout).official_url
}

export function finishedWaitPayload(url, creation) {
  const payload = { official_url: typeof url === 'string' ? url : '' }
  const creation_task_id = creationTaskId(creation)
  if (creation_task_id) payload.creation_task_id = creation_task_id
  return payload
}
