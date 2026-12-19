import test from 'node:test'
import assert from 'node:assert/strict'

import { extractLinks, countToolCalls, toolCallNameOf } from '../lib/links.js'

const msg = (role, content) => ({ role, content })

test('URL：从文本块抽取、去尾随标点、去重', () => {
  const links = extractLinks([
    msg('assistant', [
      { type: 'text', text: '参考 https://example.com/a 和 https://example.com/a，还有 https://example.com/b。' },
    ]),
  ])
  const urls = links.filter((l) => l.kind === 'url').map((l) => l.value)
  assert.deepEqual(urls, ['https://example.com/a', 'https://example.com/b'])
})

test('URL：工具结果块里的也抽（web_search 的来源链接）', () => {
  const links = extractLinks([
    msg('tool', [
      { type: 'tool-result', toolName: 'web_search', content: '结果：见 https://dsh.example.org/docs 与 http://a.b/c?x=1' },
    ]),
  ])
  const urls = links.filter((l) => l.kind === 'url').map((l) => l.value)
  assert.ok(urls.includes('https://dsh.example.org/docs'))
  assert.ok(urls.includes('http://a.b/c?x=1'))
})

test('文件路径：read 工具参数带 offset/limit → 行锚点', () => {
  const links = extractLinks([
    msg('assistant', [
      { type: 'tool-call', name: 'read', input: { file_path: 'H:\\鲸屋\\E1209-问鲸\\MEMORY.md', offset: 24, limit: 27 } },
    ]),
  ])
  const file = links.find((l) => l.kind === 'file')
  assert.ok(file)
  assert.equal(file.value, 'H:\\鲸屋\\E1209-问鲸\\MEMORY.md')
  assert.equal(file.anchor, 'L24-L50')
  assert.equal(file.source, 'read')
})

test('文件路径：正文里的 路径#L24 / 路径.ext:24 锚点', () => {
  const links = extractLinks([
    msg('assistant', [
      { type: 'text', text: '详见 H:\\鲸屋\\E1209-问鲸\\BOOT.md#L12 与 项目\\规则.md:34' },
    ]),
  ])
  const values = links.filter((l) => l.kind === 'file')
  const boot = values.find((l) => /BOOT\.md/.test(l.value))
  assert.ok(boot)
  assert.equal(boot.anchor, 'L12')
})

test('文件路径：同一文件去重，后到的锚点升级已有条目', () => {
  const links = extractLinks([
    msg('assistant', [{ type: 'text', text: '看 H:\\a\\b.md 这个文件' }]),
    msg('assistant', [{ type: 'text', text: '具体是 H:\\a\\b.md#L8' }]),
  ])
  const files = links.filter((l) => l.kind === 'file')
  assert.equal(files.length, 1)
  assert.equal(files[0].anchor, 'L8')
})

test('大小块跳过：超过 maxBlockChars 的块不扫（文件正文倾倒不是链接查找）', () => {
  const big = 'x'.repeat(2000) + 'https://hidden.example.org/' + 'y'.repeat(2000)
  const links = extractLinks([msg('tool', [{ type: 'tool-result', content: big }])], { maxBlockChars: 1024 })
  assert.equal(links.filter((l) => l.kind === 'url').length, 0)
})

test('上限：max 截断，且去重不占额外名额', () => {
  const links = extractLinks(
    [
      msg('user', 'u1 https://a.com/1 u2 https://a.com/2 u3 https://a.com/3 u4 https://a.com/4'),
      msg('user', 'again https://a.com/1'),
    ],
    { max: 2 },
  )
  assert.equal(links.length, 2)
})

test('工具名：name / toolName / tool.name 三种形状都认；skill 细化到技能名', () => {
  assert.equal(toolCallNameOf({ type: 'tool-call', name: 'pwsh' }), 'pwsh')
  assert.equal(toolCallNameOf({ type: 'tool-call', toolName: 'grep' }), 'grep')
  assert.equal(toolCallNameOf({ type: 'tool-call', tool: { name: 'glob' } }), 'glob')
  assert.equal(toolCallNameOf({ type: 'tool-call', name: 'skill', input: { name: 'dsh-doc' } }), 'skill/dsh-doc')
  assert.equal(toolCallNameOf({ type: 'text', text: 'x' }), '')
})

test('工具计数：assistant 块为主，按次数降序', () => {
  const usage = countToolCalls([
    msg('assistant', [
      { type: 'tool-call', name: 'pwsh' },
      { type: 'text', text: '先跑一下' },
      { type: 'tool-call', name: 'read', input: { file_path: 'a.md' } },
    ]),
    msg('assistant', [{ type: 'tool-call', name: 'pwsh' }]),
  ])
  assert.deepEqual(usage, [
    { name: 'pwsh', count: 2 },
    { name: 'read', count: 1 },
  ])
})

test('工具计数兜底：块形状不认识时，按 tool 消息的 toolName 数', () => {
  const usage = countToolCalls([
    { role: 'tool', toolName: 'pwsh', content: 'ok' },
    { role: 'tool', toolName: 'pwsh', content: 'ok' },
    { role: 'tool', toolName: 'read', content: 'ok' },
  ])
  assert.deepEqual(usage, [
    { name: 'pwsh', count: 2 },
    { name: 'read', count: 1 },
  ])
})

test('空历史不炸', () => {
  assert.deepEqual(extractLinks(null), [])
  assert.deepEqual(extractLinks(undefined, { max: 5 }), [])
  assert.deepEqual(countToolCalls('nonsense'), [])
})