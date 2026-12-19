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
  // 审核修正 P2-F：真实 tool/result 是 {type:'text', text} 块，正文超限同样要跳过
  const real = extractLinks([msg('tool', [{ type: 'text', text: big }])], { maxBlockChars: 1024 })
  assert.equal(real.length, 0, '大 text 块也要受 maxBlockChars 约束')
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

test('审核修正 P2-C：超过上限时保留最近出现的 max 条（不是最早的）', () => {
  const links = extractLinks(
    [
      msg('user', '旧的 https://a.com/1 https://a.com/2 https://a.com/3'),
      msg('user', '新的 https://a.com/4'),
    ],
    { max: 2 },
  )
  assert.deepEqual(links.map((l) => l.value), ['https://a.com/3', 'https://a.com/4'])
  // 重复出现会挪到末尾：最近又用一次的老链接不该被挤掉
  const again = extractLinks(
    [msg('user', 'https://a.com/1 https://a.com/2 https://a.com/3 https://a.com/1')],
    { max: 2 },
  )
  assert.deepEqual(again.map((l) => l.value), ['https://a.com/3', 'https://a.com/1'])
})

test('审核修正 P1-A：真实 deriveMessages 形状 —— tool-call.arguments 是 JSON 字符串', () => {
  const links = extractLinks([
    msg('assistant', [
      {
        type: 'tool-call',
        name: 'read',
        arguments: JSON.stringify({ file_path: 'H:\\鲸屋\\E1209-问鲸\\MEMORY.md', offset: 24, limit: 27 }),
      },
      { type: 'tool-call', name: 'skill', arguments: '{"name": "dsh-maintain"}' },
      { type: 'tool-call', name: 'read', arguments: 'not json' },
    ]),
  ])
  const file = links.find((l) => l.kind === 'file')
  assert.ok(file, '真实形状的 read 参数要出文件')
  assert.equal(file.value, 'H:\\鲸屋\\E1209-问鲸\\MEMORY.md')
  assert.equal(file.anchor, 'L24-L50')
  assert.equal(file.source, 'read')
  assert.equal(toolCallNameOf({ type: 'tool-call', name: 'skill', arguments: '{"name": "dsh-maintain"}' }), 'skill/dsh-maintain')
})

test('审核修正 P1-B：URL 不截出假文件；JSON 转义的双反斜杠路径与正常路径去重', () => {
  const links = extractLinks([
    msg('user', '口在 http://127.0.0.1:8086/v1/models 和 https://github.com/ztan4706/dsh-peer/releases/tag/v0.10.0'),
    msg('tool', [
      {
        type: 'text',
        text: 'JSON 里是 "H:\\\\鲸屋\\\\E1021-饱鲸\\\\STATE.md"，正文里也写了 H:\\鲸屋\\E1021-饱鲸\\STATE.md',
      },
    ]),
    msg('tool', [{ type: 'text', text: '同上 H:\\鲸屋\\E1021-饱鲸\\STATE.md#L3' }]),
  ])
  const files = links.filter((l) => l.kind === 'file')
  assert.equal(files.length, 1, '同一文件只留一条：' + JSON.stringify(files.map((f) => f.value)))
  assert.equal(files[0].value, 'H:\\鲸屋\\E1021-饱鲸\\STATE.md')
  assert.equal(files[0].anchor, 'L3')
  for (const l of links) assert.ok(!/^[a-z]?:\/\//i.test(l.value) || l.kind === 'url', 'URL 片段不能当文件：' + l.value)
  const urls = links.filter((l) => l.kind === 'url').map((l) => l.value)
  assert.ok(urls.includes('http://127.0.0.1:8086/v1/models'))
  assert.ok(urls.includes('https://github.com/ztan4706/dsh-peer/releases/tag/v0.10.0'))
})

test('工具名：name / toolName / tool.name 三种形状都认；skill 细化到技能名', () => {
  assert.equal(toolCallNameOf({ type: 'tool-call', name: 'pwsh' }), 'pwsh')
  assert.equal(toolCallNameOf({ type: 'tool-call', toolName: 'grep' }), 'grep')
  assert.equal(toolCallNameOf({ type: 'tool-call', tool: { name: 'glob' } }), 'glob')
  assert.equal(toolCallNameOf({ type: 'tool-call', name: 'skill', input: { name: 'dsh-doc' } }), 'skill/dsh-doc')
  assert.equal(toolCallNameOf({ type: 'tool-call', name: 'skill', arguments: '{"name":"dsh-doc"}' }), 'skill/dsh-doc')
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

test('2026-12-19 hotfix：超长多段路径没有 #L 时也不能回溯爆炸', () => {
  const long = 'H:\\鲸屋\\' + Array.from({ length: 40 }, (_, i) => 'dir' + i).join('\\') + '\\file.md'
  const t0 = Date.now()
  const links = extractLinks([msg('tool', [{ type: 'text', text: '看 ' + long + ' 和 项目\\a\\b\\c\\d\\e\\f.txt:34' }])])
  const ms = Date.now() - t0
  assert.ok(ms < 1000, 'path regex took ' + ms + 'ms')
  assert.ok(links.some((l) => l.kind === 'file' && l.value === long), 'long path still extracted')
  assert.ok(links.some((l) => l.kind === 'file' && /规则|f\.txt/.test(l.value)), 'relative path still extracted')
})
