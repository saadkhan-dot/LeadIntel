const terminal = new Set(['completed', 'failed', 'cancelled'])
const rank = { queued: 0, running: 1, cancelling: 2, completed: 3, failed: 3, cancelled: 3 }

export function preferNewerJob(previous, incoming) {
  if (!incoming) return previous
  if (!previous || previous._id !== incoming._id) return previous || incoming
  const oldTime = Date.parse(previous.updatedAt || '')
  const newTime = Date.parse(incoming.updatedAt || '')
  if (Number.isFinite(oldTime) && Number.isFinite(newTime) && newTime < oldTime) return previous
  if (terminal.has(previous.status) && !terminal.has(incoming.status)) return previous
  if (oldTime === newTime && (rank[previous.status] || 0) > (rank[incoming.status] || 0)) return previous
  return incoming
}

export function selectMonitorJob(previous, queueActive, allJobs = []) {
  const jobs = Array.isArray(allJobs) ? allJobs : []
  if (queueActive) {
    if (!previous) return queueActive
    if (previous._id === queueActive._id) return preferNewerJob(previous, queueActive)
    const refreshedPrev = jobs.find(j => j._id === previous._id)
    const prevStatus = refreshedPrev?.status || previous.status
    if (!['running', 'cancelling'].includes(prevStatus) || ['running', 'cancelling'].includes(queueActive.status)) {
      return queueActive
    }
    return refreshedPrev ? preferNewerJob(previous, refreshedPrev) : queueActive
  }

  if (previous) {
    const updated = jobs.find(j => j._id === previous._id)
    return updated ? preferNewerJob(previous, updated) : previous
  }

  if (!jobs.length) return null
  return jobs.find(j => ['queued', 'running', 'cancelling'].includes(j.status)) || jobs[0]
}
