import test from 'node:test'
import assert from 'node:assert/strict'

import { normalizePath, isUnder, matchRule, bucketFor, docDirFor } from '../lib/rooms.js'

test('路径归一：分隔符、尾斜杠、Windows 大小写', () => {
  assert.equal(normalizePath('H:\\鲸屋\\X\\'), 'h:/鲸屋/x')
  assert.equal(normalizePath('/a/b///'), '/a/b')
  assert.equal(normalizePath(''), '')
})

test('isUnder：子路径在、同路径在、兄弟路径不在', () => {
  assert.equal(isUnder('H:\\鲸屋\\E1021-饱鲸\\项目', 'H:/鲸屋/E1021-饱鲸'), true)
  assert.equal(isUnder('H:/鲸屋/E1021-饱鲸', 'H:\\鲸屋\\E1021-饱鲸\\'), true)
  assert.equal(isUnder('H:/鲸屋/E1022-Echo', 'H:/鲸屋/E1021-饱鲸'), false)
  assert.equal(isUnder('H:/鲸屋/E1021-饱鲸X', 'H:/鲸屋/E1021-饱鲸'), false, '前缀相同但不是子目录')
  assert.equal(isUnder('', 'H:/x'), false)
})

test('房间归属：屋里的会话吃房主四件套', () => {
  const b = bucketFor('H:\\鲸屋\\E1021-饱鲸\\项目\\x', {
    roomRoot: 'H:\\鲸屋\\E1021-饱鲸',
    handoffDir: 'H:/鲸屋/E1021-饱鲸/交接/自动',
    readHint: '读 BOOT.md',
    registryPath: '项目/归档.md',
    handoffHint: 'python 交接.py',
  })
  assert.equal(b.scope, 'owner')
  assert.equal(b.handoffDir, 'H:/鲸屋/E1021-饱鲸/交接/自动')
  assert.equal(b.readHint, '读 BOOT.md')
  assert.equal(b.registryPath, '项目/归档.md')
})

test('房间归属：屋外会话走路人方案——四件套全清、文档落它自己的 .dsh/handoff', () => {
  const b = bucketFor('E:\\DSH local workstation', {
    roomRoot: 'H:\\鲸屋\\E1021-饱鲸',
    handoffDir: 'H:/鲸屋/E1021-饱鲸/交接/自动',
    readHint: '读 BOOT.md',
    registryPath: '项目/归档.md',
    handoffHint: 'python 交接.py',
  })
  assert.equal(b.scope, 'stranger')
  assert.equal(b.handoffDir, '')
  assert.equal(b.readHint, '')
  assert.equal(b.registryPath, '')
  assert.equal(b.handoffHint, '')
  assert.equal(docDirFor(b), 'E:/DSH local workstation/.dsh/handoff')
})

test('没配 roomRoot：行为跟老版本一致（谁都吃全局）', () => {
  const b = bucketFor('E:\\anywhere', { handoffDir: 'H:/x', readHint: 'r' })
  assert.equal(b.scope, 'owner')
  assert.equal(b.handoffDir, 'H:/x')
})

test('workspaceRules：最长前缀优先，缺的字段回落到默认', () => {
  const cfg = {
    roomRoot: 'H:/鲸屋/E1021-饱鲸',
    handoffDir: 'H:/default/handoff',
    readHint: '默认提示',
    workspaceRules: [
      { match: 'E:/DSH local workstation', readHint: '管家的提示' },
      { match: 'E:/DSH local workstation/room2', handoffDir: 'E:/r2/handoff', readHint: '二号房间' },
      { match: 'F:/other', handoffDir: 'F:/other/handoff' },
    ],
  }
  const a = bucketFor('E:/DSH local workstation/project', cfg)
  assert.equal(a.scope, 'owner')
  assert.equal(a.readHint, '管家的提示')
  assert.equal(a.handoffDir, 'H:/default/handoff', '规则没写就回落默认')

  const b = bucketFor('E:/DSH local workstation/room2/sub', cfg)
  assert.equal(b.handoffDir, 'E:/r2/handoff', '更长的 match 赢')
  assert.equal(b.readHint, '二号房间')

  const c = bucketFor('E:/DSH local workstation/room3', cfg)
  assert.equal(c.readHint, '管家的提示', 'room2 不该盖住更短的规则')
})

test('matchRule 对空规则表、坏规则都稳', () => {
  assert.equal(matchRule('H:/x', null), null)
  assert.equal(matchRule('H:/x', [{}, { match: '' }]), null)
})

test('L-01：配了 roomRoot 时空/空白 cwd 一律 stranger＋unknownCwd，不落房主或兜底目录', () => {
  const cfg = {
    roomRoot: 'H:/鲸屋/E1021-饱鲸',
    handoffDir: 'H:/鲸屋/E1021-饱鲸/项目/DSH维护/交接/自动',
    readHint: 'BOOT',
    registryPath: '归档.md',
    handoffHint: 'secret owner command',
    workspaceRules: [{ match: 'E:/team', readHint: 'team' }],
  }
  for (const cwd of ['', '   ', undefined, null]) {
    const b = bucketFor(cwd, cfg)
    assert.equal(b.scope, 'stranger')
    assert.equal(b.unknownCwd, true)
    assert.equal(b.handoffDir, '')
    assert.equal(b.readHint, '')
    assert.equal(b.registryPath, '')
    assert.equal(b.handoffHint, '')
    assert.equal(docDirFor(b), '', '未知 cwd 不能拿到任何可写目录')
  }
  assert.equal(bucketFor('E:/team', cfg).scope, 'owner')
  assert.equal(bucketFor('E:/team', cfg).unknownCwd, false)
  assert.equal(bucketFor('', { handoffDir: 'H:/legacy', readHint: 'r' }).scope, 'owner', '未配 roomRoot 保持旧兼容')
})

test('1.15.1：cwd 是文件系统根 / 不算 unknownCwd，stranger 兜底目录 / .dsh/handoff；规则可接管', () => {
  const cfg = {
    roomRoot: 'H:/鲸屋/E1021-饱鲸',
    handoffDir: 'H:/鲸屋/E1021-饱鲸/项目/DSH维护/交接/自动',
    readHint: 'BOOT',
    registryPath: '归档.md',
    handoffHint: 'owner cmd',
  }
  for (const cwd of ['/', '//', '///', '\\', ' / ']) {
    const b = bucketFor(cwd, cfg)
    assert.equal(b.unknownCwd, false, `cwd=${JSON.stringify(cwd)} 不该是 unknownCwd`)
    assert.equal(b.scope, 'stranger', '根目录不是房主的屋子')
    assert.equal(b.handoffDir, '', '不拿房主 handoffDir')
    assert.equal(b.readHint, '', '不拿房主 readHint')
    assert.equal(b.registryPath, '')
    assert.equal(b.handoffHint, '')
    assert.equal(docDirFor(b), '/.dsh/handoff', '根目录的兜底目录不要拼出 //')
  }
  const ruled = bucketFor('/', { ...cfg, workspaceRules: [{ match: '/', readHint: 'rule hint' }] })
  assert.equal(ruled.scope, 'owner', '显式 workspaceRules 命中仍走 owner（NAS 绕路可继续用）')
  assert.equal(ruled.unknownCwd, false)
  assert.equal(ruled.readHint, 'rule hint')
  assert.equal(ruled.handoffDir, cfg.handoffDir, '规则没写 handoffDir 就回落默认')
  assert.equal(bucketFor('   ', cfg).unknownCwd, true, '真读不到 cwd 仍 fail-closed')
  assert.equal(bucketFor(undefined, cfg).unknownCwd, true)
})
