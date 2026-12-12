// Retrying a read/download of an existing job never submits another generation.
import { officialTaskId } from './official-video.mjs'
import {
  describeShutdownReason,
  formatWaitInterrupt,
  registerActiveWait,
  unregisterActiveWait,
  updateActiveWait,
} from './shutdown-state.mjs'

export function videoPending(message = '原任务仍待核对，已保存恢复记录', extra = {}) {
  return Object.assign(Error(message), { code: 'VIDEO_RESULT_PENDING', ...extra })
}

export function isVideoUpstreamFailure(message) {
  return /豆包官方生成失败|Doubao video task failed/.test(String(message || ''))
}

export function officialStatusFromWaitError(error) {
  const message = String(error?.message || error || '').replace(/\s+/g, ' ').trim()
  if (!message) return ''
  return `未知（上次查询未完成：${message.slice(0, 180)}）`
}

export async function waitExistingVideo(run, job, target, { closed = () => false, log = () => {}, delay = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const startedAt = Date.now()
  const official = officialTaskId(job?.official_task_id || job?.id, {
    conversationId: job?.conversationId || job?.conversation_id || '',
  })
  const waitId = registerActiveWait({
    officialTaskId: official,
    jobId: job?.id || '',
    status: 'waiting',
    startedAt,
  })
  let lastWaitError = ''
  const interrupt = () => {
    const waitedMs = Math.max(0, Date.now() - startedAt)
    const officialStatus = officialStatusFromWaitError(lastWaitError)
    const closeReason = describeShutdownReason()
    const message = formatWaitInterrupt({
      officialTaskId: official,
      waitedMs,
      officialStatus,
      closeReason,
      lastWaitError,
    })
    log(message)
    return videoPending('原任务仍待核对，已保存恢复记录', {
      officialTaskId: official,
      waitedMs,
      officialStatus: officialStatus || '未知（尚未拿到查询结果）',
      closeReason,
      lastWaitError,
    })
  }
  try {
    while (!closed()) {
      try {
        return await run('wait', { job, target }, 330000)
      } catch (e) {
        if (isVideoUpstreamFailure(e.message)) throw Object.assign(e, { code: 'VIDEO_UPSTREAM_FAILED' })
        lastWaitError = e?.message || String(e)
        updateActiveWait(waitId, { officialStatus: officialStatusFromWaitError(lastWaitError), status: 'waiting' })
        if (closed()) throw interrupt()
        log('视频尚未确认完成，继续查询原任务 ' + job.id + '，不重新生成')
        await delay(8000)
      }
    }
    throw interrupt()
  } finally {
    unregisterActiveWait(waitId)
  }
}
