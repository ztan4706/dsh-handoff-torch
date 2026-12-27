// DSH 0.3.0-rc.2 host-contract adapters used by the handoff workflow.
// Keep these pure so the smoke tests can pin the real host shapes, not a
// convenient `{ code: 'ok' }` invented by a fake.

const TASK_STATUSES = new Set(['active', 'paused', 'ended'])

/**
 * Classify what `schedule.run` told us.
 *
 * DSH rc.2 `ScheduleRunResult`:
 *   - admitted: ScheduleCatalogEntry (task record, NO `code`)
 *   - pending:  { id, code: 'schedule_execution_pending' }
 *   - miss:     { id, code: 'schedule_not_found' }
 *
 * `code: 'ok'` is retained only for older hosts/harnesses whose run result
 * used that convention. A malformed / unknown response stays unknown: callers
 * must not turn an unrecognised shape into a confirmed handoff.
 *
 * @param {unknown} result raw value returned by ctx.schedule.run
 * @param {string} taskId id returned by ctx.schedule.create
 * @returns {'admitted'|'pending'|'not-found'|'unknown'}
 */
export function classifyScheduleRunResult(result, taskId) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return 'unknown'
  const code = result.code
  if (code === 'schedule_execution_pending') return 'pending'
  if (code === 'schedule_not_found') return 'not-found'
  if (code === 'ok') return 'admitted'
  if (code !== undefined && code !== null && code !== '') return 'unknown'

  // rc.2 admitted: the task catalog entry. Prefer a strict identity check so
  // `{}` or another task's record cannot confirm our successor.
  if (!taskId || String(result.id || '') !== String(taskId)) return 'unknown'
  if (!result.target || typeof result.target !== 'object' || Array.isArray(result.target)) return 'unknown'
  if (!TASK_STATUSES.has(result.status)) return 'unknown'
  return 'admitted'
}

/**
 * Read the structured activity array from an archive refusal. Supports both the
 * workspaceController RemoteError shape ({ code, details: { sessionId, activity } })
 * and the workspaceRegistry fallback error class ({ name, sessionId, activity }).
 * Returns null for plain / wrong-session / malformed errors.
 *
 * @param {unknown} error caught archive failure
 * @param {string} sessionId source session being archived
 * @returns {readonly unknown[] | null}
 */
function archiveActivityOf(error, sessionId) {
  const wanted = String(sessionId || '')
  if (!wanted || !error || typeof error !== 'object') return null
  const candidates = [error]
  if (error.rpcError && typeof error.rpcError === 'object' && error.rpcError !== error) candidates.push(error.rpcError)
  for (const item of candidates) {
    const controller = item.code === 'workspace/session-active'
    const registry = !item.code && item.name === 'WorkspaceActiveSessionError'
    if (!controller && !registry) continue
    const details = item.details && typeof item.details === 'object' ? item.details : item
    const sid = details.sessionId ?? item.sessionId
    if (sid === undefined || sid === null || String(sid) !== wanted) continue
    const activity = Array.isArray(details.activity) ? details.activity : (Array.isArray(item.activity) ? item.activity : null)
    if (activity) return activity
  }
  return null
}

/**
 * Whether an archive refusal is rc.2's structured "only schedule activity"
 * answer for this exact session. Plain/unstructured errors (including old
 * hosts) are never escalated by guessing from their message text.
 *
 * @param {unknown} error caught archive failure
 * @param {string} sessionId source session being archived
 * @returns {boolean}
 */
export function isScheduleOnlyRefusal(error, sessionId) {
  const activity = archiveActivityOf(error, sessionId)
  return Boolean(
    activity
    && activity.length > 0
    && activity.every((entry) => entry && typeof entry === 'object' && entry.kind === 'schedule'),
  )
}

/**
 * Issue #4 safety veto: does this refusal say an in-flight subagent is still
 * attached? Structured activity is authoritative; the legacy message fallback
 * only ever blocks a forced archive (false positives merely defer it), never
 * escalates stopActivity.
 *
 * @param {unknown} error caught archive failure
 * @param {string} sessionId source session being archived
 * @returns {boolean}
 */
export function isSubagentRefusal(error, sessionId) {
  const activity = archiveActivityOf(error, sessionId)
  if (activity) {
    return activity.some((entry) => entry && typeof entry === 'object' && /subagent/i.test(String(entry.kind || '')))
  }
  if (!error || typeof error !== 'object') return false
  const messages = [error.message, error.rpcError?.message]
    .filter((text) => typeof text === 'string' && text)
  return messages.some((text) => /session is active \([^)]*subagent/i.test(text))
}
