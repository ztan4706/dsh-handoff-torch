// Workspace/schedule placement across DSH 0.3 and 0.4 (workspace v3).
// Keep this module dependency-free so the handoff smoke suite can import it directly.
import fs from 'node:fs'
import path from 'node:path'

function canonicalDir(value) {
  let s = String(value || '').trim()
  if (!s) return ''
  try {
    s = fs.realpathSync.native(s)
  } catch {
    s = path.resolve(s)
  }
  s = s.replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? s.toLowerCase() : s
}

export function isWorkspaceV3Registry(registry) {
  return Boolean(registry && typeof registry.environments?.mainDirectory === 'function')
}

/** The main directory of a workspace: legacy Workspace.path or v3 default environment. */
export function workspaceDirectory(registry, workspace) {
  if (!workspace) return ''
  if (typeof workspace.path === 'string' && workspace.path.trim()) return workspace.path.trim()
  if (!isWorkspaceV3Registry(registry) || workspace.defaultEnvironmentId === undefined) return ''
  try {
    const dir = registry.environments.mainDirectory(workspace.defaultEnvironmentId)
    return typeof dir === 'string' ? dir.trim() : ''
  } catch {
    return ''
  }
}

/**
 * Fields for schedule.create's `new_once.create`.
 * - rc.4: { cwd }
 * - v3: { workspaceId } when the source session or its directory identifies one workspace.
 * - v3 ungrouped session: { cwd }.
 * Throws when a path-only lookup has multiple workspace candidates; never pick the first silently.
 */
export function successorWorkspacePlacement(registry, sessionId, cwd) {
  const target = {}
  if (!isWorkspaceV3Registry(registry)) {
    if (cwd) target.cwd = String(cwd)
    return target
  }

  let workspaceId = ''
  if (typeof registry.resolveBySession === 'function') {
    try {
      const owner = registry.resolveBySession(sessionId)
      if (owner && owner.id !== undefined && owner.id !== null) workspaceId = String(owner.id)
    } catch {
      // Fall back to the directory lookup below.
    }
  }

  if (!workspaceId) {
    const wanted = canonicalDir(cwd)
    if (wanted) {
      let workspaces = []
      try {
        workspaces = registry.list() || []
      } catch {
        workspaces = []
      }
      const matches = workspaces.filter((workspace) => {
        const dir = canonicalDir(workspaceDirectory(registry, workspace))
        return Boolean(dir && dir === wanted)
      })
      if (matches.length > 1) {
        const ids = matches.map((workspace) => String(workspace.id || '')).filter(Boolean).join(', ')
        throw new Error(`Ambiguous workspace for cwd ${cwd}; candidates: ${ids || '(unknown ids)'}`)
      }
      if (matches.length === 1 && matches[0].id !== undefined && matches[0].id !== null) {
        workspaceId = String(matches[0].id)
      }
    }
  }

  if (workspaceId) target.workspaceId = workspaceId
  else if (cwd) target.cwd = String(cwd)
  return target
}
