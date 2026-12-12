// Startup scan of pending / needs-review records. Logging only: decisions match
// pendingDirectVideos() and current canvas-worker resume rules. No new auto-resume.
import fs from 'node:fs'
import path from 'node:path'
import { officialTaskId } from './official-video.mjs'

const RESUMABLE_STATUS = new Set(['running', 'pending', 'media_ready'])

export function inspectDirectVideoRecords(dataDir) {
  const root = path.join(dataDir, 'direct-video')
  if (!fs.existsSync(root)) return []
  return fs.readdirSync(root).flatMap((id) => {
    const file = path.join(root, id, 'task.json')
    try {
      const journal = JSON.parse(fs.readFileSync(file, 'utf8'))
      const official = officialTaskId(journal.official_task_id || journal.job?.id, {
        conversationId: journal.job?.conversationId || journal.job?.conversation_id || '',
        localId: id,
      })
      const hasJob = !!journal.job
      const canvasTaskId = journal.canvasTask?.taskId || ''
      const status = journal.status || ''
      const resumable = RESUMABLE_STATUS.has(status) && hasJob && !!canvasTaskId
      let skipReason = ''
      if (!resumable) {
        if (!RESUMABLE_STATUS.has(status)) skipReason = `状态为 ${status || '未知'}，不在可恢复范围（running/pending/media_ready）`
        else if (!hasJob) skipReason = '恢复记录缺少已提交的任务号，禁止重新生成，因此不会自动恢复'
        else skipReason = '直连接口任务没有画布任务号，启动时不会自动继续轮询'
      }
      return [{ recordId: id, status, officialTaskId: official, canvasTaskId, resumable, skipReason }]
    } catch (error) {
      return [{
        recordId: id,
        status: '',
        officialTaskId: '',
        canvasTaskId: '',
        resumable: false,
        skipReason: '恢复记录无法读取：' + (error?.message || error),
      }]
    }
  })
}

export function inspectNeedsReviewTasks(dataDir) {
  const root = path.join(dataDir, 'outputs')
  if (!fs.existsSync(root)) return []
  return fs.readdirSync(root).flatMap((id) => {
    try {
      const task = JSON.parse(fs.readFileSync(path.join(root, id, 'task.json'), 'utf8'))
      if (task?.status !== 'needs-review') return []
      const official = officialTaskId(task.official_task_id, {
        conversationId: task.conversation_id || '',
        localId: task.id || id,
      })
      return [{
        taskId: task.id || id,
        status: task.status,
        officialTaskId: official,
        error: String(task.error || ''),
      }]
    } catch {
      return []
    }
  })
}

export function describeRecoveryDecision(record, { canvasWorkerReady = false, unpaired = false, skipAllReason = '' } = {}) {
  const official = record.officialTaskId || '无'
  const canvas = record.canvasTaskId ? `画布任务=${record.canvasTaskId}` : '无画布任务号'
  const prefix = `警告：恢复记录 recordId=${record.recordId} 官方单号=${official} 状态=${record.status || '未知'} ${canvas}`
  if (skipAllReason) return `${prefix}：跳过自动恢复，原因=${skipAllReason}`
  if (record.resumable && unpaired) return `${prefix}：跳过自动恢复，原因=画布执行器未配对，不会自动恢复查询`
  if (record.resumable && !canvasWorkerReady) return `${prefix}：跳过自动恢复，原因=画布执行器未启动，不会自动恢复查询`
  if (record.resumable) return `${prefix}：将恢复查询原任务，不重新生成`
  return `${prefix}：跳过自动恢复，原因=${record.skipReason || '不符合当前自动恢复条件'}`
}

export function logPendingRecoveryScan(dataDir, log = () => {}, options = {}) {
  const records = inspectDirectVideoRecords(dataDir)
  const reviews = inspectNeedsReviewTasks(dataDir)
  log(`${records.length || reviews.length ? '警告：' : ''}启动扫描待核对/恢复记录：直连记录 ${records.length} 条，接口待核对 ${reviews.length} 条`)
  if (!records.length && !reviews.length) {
    log('启动扫描待核对/恢复记录：没有待恢复或待核对记录')
    return { records, reviews }
  }
  for (const record of records) log(describeRecoveryDecision(record, options))
  for (const task of reviews) {
    const official = task.officialTaskId || '无'
    log(`警告：接口任务 ${task.taskId} 状态=needs-review 官方单号=${official}：跳过自动恢复，原因=待核对任务需人工查看，启动后不会自动继续轮询`)
  }
  return { records, reviews }
}
