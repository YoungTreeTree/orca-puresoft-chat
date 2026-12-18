import assert from 'node:assert/strict'
import { test } from 'orca/testing'
import { parseSafeHttpsUrl, renderMarkdown, splitTableRow } from './chat-markdown.ts'

interface FakeText {
  kind: 'text'
  data: string
}

interface FakeElement {
  kind: 'element' | 'fragment'
  tag: string
  className: string
  type: string
  title: string
  attributes: Map<string, string>
  childNodes: FakeNode[]
  textContent: string
  append(...nodes: (FakeNode | string)[]): void
  setAttribute(name: string, value: string): void
  getAttribute(name: string): string | null
  queryAll(predicate: (el: FakeElement) => boolean): FakeElement[]
}

type FakeNode = FakeText | FakeElement

function createFakeDocument() {
  function makeNode(kind: 'element' | 'fragment', tag: string): FakeElement {
    const attributes = new Map<string, string>()
    const childNodes: FakeNode[] = []
    const el: FakeElement = {
      kind,
      tag,
      className: '',
      type: '',
      title: '',
      attributes,
      childNodes,
      get textContent() {
        return childNodes.map(c => c.kind === 'text' ? c.data : c.textContent).join('')
      },
      set textContent(value: string) {
        childNodes.length = 0
        if (value) childNodes.push({ kind: 'text', data: value })
      },
      append(...nodes: (FakeNode | string)[]) {
        for (const node of nodes) {
          if (typeof node === 'string') {
            if (node) childNodes.push({ kind: 'text', data: node })
          } else if (node.kind === 'fragment') {
            childNodes.push(...node.childNodes)
            node.childNodes.length = 0
          } else {
            childNodes.push(node)
          }
        }
      },
      setAttribute(name: string, value: string) {
        attributes.set(name, value)
      },
      getAttribute(name: string) {
        return attributes.get(name) ?? null
      },
      queryAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
        const out: FakeElement[] = []
        for (const child of childNodes) {
          if (child.kind !== 'text') {
            if (predicate(child)) out.push(child)
            out.push(...child.queryAll(predicate))
          }
        }
        return out
      },
    }
    return el
  }

  return {
    createDocumentFragment() {
      return makeNode('fragment', '#fragment') as unknown as DocumentFragment
    },
    createElement(tag: string) {
      return makeNode('element', tag) as unknown as HTMLElement
    },
    createTextNode(data: string) {
      return { kind: 'text', data } as unknown as Text
    },
  } as unknown as Document
}

function render(md: string, onLink?: (url: string) => void): FakeElement {
  const doc = createFakeDocument()
  const fragment = renderMarkdown(md, {
    doc,
    createLink: onLink
      ? url => {
        onLink(url)
        const btn = doc.createElement('button') as unknown as FakeElement
        btn.className = 'link'
        btn.type = 'button'
        btn.title = url
        return btn as unknown as HTMLButtonElement
      }
      : undefined,
  })
  return fragment as unknown as FakeElement
}

function elements(node: FakeElement): FakeElement[] {
  return node.childNodes.filter((c): c is FakeElement => c.kind !== 'text')
}

test('parses basic GFM table with inline code, bold, emoji and alignment markers', () => {
  const root = render([
    '| 成员 | 用户名 | 角色标识 | 分数 |',
    '| :--- | :---: | --- | ---: |',
    '| **Alice** | `alice` | `role_owner` | 100 |',
    '| 🚀 Bot | `studio_bot` | `role_helper` | *99* |',
  ].join('\n'))

  const top = elements(root)
  assert.equal(top.length, 1)
  assert.equal(top[0].tag, 'div')
  assert.equal(top[0].className, 'md-table-wrap')

  const table = elements(top[0])[0]
  assert.equal(table.tag, 'table')
  assert.equal(table.className, 'md-table')

  const [thead, tbody] = elements(table)
  assert.equal(thead.tag, 'thead')
  assert.equal(tbody.tag, 'tbody')

  const ths = elements(elements(thead)[0])
  assert.deepEqual(ths.map(th => th.textContent), ['成员', '用户名', '角色标识', '分数'])
  assert.deepEqual(ths.map(th => th.getAttribute('data-align')), ['left', 'center', null, 'right'])

  const rows = elements(tbody)
  assert.equal(rows.length, 2)

  const row1 = elements(rows[0])
  assert.equal(elements(row1[0])[0].tag, 'strong')
  assert.equal(elements(row1[0])[0].textContent, 'Alice')
  assert.equal(elements(row1[1])[0].tag, 'code')
  assert.equal(elements(row1[1])[0].textContent, 'alice')
  assert.equal(elements(row1[2])[0].tag, 'code')
  assert.equal(elements(row1[2])[0].textContent, 'role_owner')
  assert.equal(row1[3].getAttribute('data-align'), 'right')

  const row2 = elements(rows[1])
  assert.equal(row2[0].textContent, '🚀 Bot')
  assert.equal(elements(row2[3])[0].tag, 'em')
  assert.equal(elements(row2[3])[0].textContent, '99')
})

test('supports tables without outer pipes, escaped pipes, wide columns and ragged rows', () => {
  assert.deepEqual(splitTableRow('a \\| b | c'), ['a | b', 'c'])
  assert.deepEqual(splitTableRow('| a | b\\|'), ['a', 'b|'])
  assert.deepEqual(splitTableRow('| a \\\\| b |'), ['a \\\\', 'b'])

  const root = render([
    'Col1 | Col2 | Col3 | Col4 | Col5',
    '--- | :--- | :---: | ---: | ---',
    'a \\| b | `c \\| d` | e',
    '1 | 2 | 3 | 4 | 5 | extra',
  ].join('\n'))

  const table = root.queryAll(el => el.tag === 'table')[0]
  assert.ok(table)
  const [thead, tbody] = elements(table)
  assert.equal(elements(elements(thead)[0]).length, 5)

  const [r1, r2] = elements(tbody)
  const r1Cells = elements(r1)
  assert.equal(r1Cells.length, 5)
  assert.equal(r1Cells[0].textContent, 'a | b')
  assert.equal(elements(r1Cells[1])[0].tag, 'code')
  assert.equal(elements(r1Cells[1])[0].textContent, 'c | d')
  assert.equal(r1Cells[2].textContent, 'e')
  assert.equal(r1Cells[3].textContent, '')
  assert.equal(r1Cells[4].textContent, '')

  const r2Cells = elements(r2)
  assert.equal(r2Cells.length, 5)
  assert.deepEqual(r2Cells.map(c => c.textContent), ['1', '2', '3', '4', '5'])
})

test('does not misparse pipe text, mismatched headers, or horizontal rules as tables', () => {
  const cases = [
    '仅一行 a | b | c',
    'a | b\nc | d',
    '| a | b |\n| --- |',
    '| a | b |\n| --- | nope |',
    '标题\n---',
  ]
  for (const input of cases) {
    const root = render(input)
    assert.equal(root.queryAll(el => el.tag === 'table').length, 0, input)
  }

  const hrRoot = render('段落一\n\n---\n\n段落二')
  assert.deepEqual(elements(hrRoot).map(e => e.tag), ['p', 'hr', 'p'])
})

test('accurately closes tables, code blocks and blockquotes at adjacent block boundaries', () => {
  const root = render([
    '前置说明：',
    '| 键 | 值 |',
    '| --- | --- |',
    '| k1 | `v1` |',
    '紧跟表格后的段落',
    '> 引用第一行',
    '> - 引用内列表项',
    '紧跟引用后的段落',
    '```ts',
    'const x = 1 | 2',
    '```',
    '紧跟代码块后的段落',
  ].join('\n'))

  const top = elements(root)
  assert.deepEqual(top.map(e => e.tag), ['p', 'div', 'p', 'blockquote', 'p', 'pre', 'p'])
  assert.equal(top[0].textContent, '前置说明：')
  assert.equal(top[1].className, 'md-table-wrap')
  assert.equal(top[1].queryAll(e => e.tag === 'tr').length, 2)
  assert.equal(top[2].textContent, '紧跟表格后的段落')
  assert.deepEqual(elements(top[3]).map(e => e.tag), ['p', 'ul'])
  assert.equal(top[4].textContent, '紧跟引用后的段落')
  const code = elements(top[5])[0]
  assert.equal(code.tag, 'code')
  assert.equal(code.getAttribute('data-lang'), 'ts')
  assert.equal(code.textContent, 'const x = 1 | 2')
  assert.equal(top[6].textContent, '紧跟代码块后的段落')
})

test('renders blockquote with nested bold title, unordered and ordered lists', () => {
  const root = render([
    '> **使用提示**',
    '> - 新版客户端发布后，可在 **设置 → 账号安全** 中随时修改自己的密码，并管理个人唯一一把 **Personal Key**（生成 / 重新生成 / 吊销）。',
    '> - Orca 侧边栏聊天插件继续使用 **Personal Key** 直接登录即可。',
    '>',
    '> 1. 第一步',
    '> 2. 第二步',
  ].join('\n'))

  const top = elements(root)
  assert.equal(top.length, 1)
  assert.equal(top[0].tag, 'blockquote')

  const children = elements(top[0])
  assert.deepEqual(children.map(c => c.tag), ['p', 'ul', 'ol'])
  assert.equal(elements(children[0])[0].tag, 'strong')
  assert.equal(elements(children[0])[0].textContent, '使用提示')

  const ulItems = elements(children[1])
  assert.equal(ulItems.length, 2)
  assert.deepEqual(ulItems[0].queryAll(e => e.tag === 'strong').map(e => e.textContent), ['设置 → 账号安全', 'Personal Key'])
  assert.equal(ulItems[1].queryAll(e => e.tag === 'strong')[0].textContent, 'Personal Key')

  const olItems = elements(children[2])
  assert.deepEqual(olItems.map(li => li.textContent), ['第一步', '第二步'])
})

test('renders inline formatting, strikethrough, nested lists, and preserves plain punctuation', () => {
  const root = render([
    '包含 ~~已废弃~~、**加粗**、*斜体*、***粗斜体***、**`粗代码`** 与 2 * 3 * 4 和 psc_demo_123。',
    '',
    '3. 从三开始',
    '   - 嵌套子项 A',
    '   - 嵌套子项 B',
    '4. 第四项',
  ].join('\n'))

  const [p, ol] = elements(root)
  assert.equal(p.tag, 'p')
  assert.equal(p.queryAll(e => e.tag === 's')[0].textContent, '已废弃')
  assert.equal(p.queryAll(e => e.tag === 'em').map(e => e.textContent).join(','), '斜体,粗斜体')
  assert.equal(p.queryAll(e => e.tag === 'code')[0].textContent, '粗代码')
  assert.ok(p.textContent.includes('2 * 3 * 4'))
  assert.ok(p.textContent.includes('psc_demo_123'))

  assert.equal(ol.tag, 'ol')
  assert.equal(ol.getAttribute('start'), '3')
  const items = elements(ol)
  assert.equal(items.length, 2)
  const nestedUl = items[0].queryAll(e => e.tag === 'ul')[0]
  assert.ok(nestedUl)
  assert.deepEqual(elements(nestedUl).map(li => li.textContent), ['嵌套子项 A', '嵌套子项 B'])
})

test('blocks raw HTML injection and dangerous link protocols across all constructs', () => {
  assert.equal(parseSafeHttpsUrl('https://example.com/a(b)'), 'https://example.com/a(b)')
  assert.equal(parseSafeHttpsUrl('javascript:alert(1)'), null)
  assert.equal(parseSafeHttpsUrl('data:text/html,<script>alert(1)</script>'), null)
  assert.equal(parseSafeHttpsUrl('http://example.com'), null)
  assert.equal(parseSafeHttpsUrl('https://user:pass@example.com'), null)

  const opened: string[] = []
  const root = render([
    '# <script>alert(1)</script>',
    '',
    '<img src=x onerror=alert(1)> [坏1](javascript:alert(1)) [坏2](data:text/html,hi) [坏3](http://insecure.example) [坏4](https://u:p@example.com) [好链接](https://example.com/docs_(v2))',
    '',
    '| <svg onload=alert(1)> | 链接 |',
    '| --- | --- |',
    '| <a href="javascript:alert(1)">x</a> | [点击](JAVASCRIPT:void(0)) [安全](https://puresoft.example/help) |',
    '',
    '```ts" onclick="alert(1)',
    '<script>still text</script>',
    '```',
  ].join('\n'), url => opened.push(url))

  const forbidden = new Set(['script', 'img', 'svg', 'a', 'iframe', 'style', 'object'])
  assert.deepEqual(root.queryAll(el => forbidden.has(el.tag)), [])

  const links = root.queryAll(el => el.tag === 'button' && el.className === 'link')
  assert.deepEqual(links.map(l => [l.textContent, l.title]), [
    ['好链接', 'https://example.com/docs_(v2)'],
    ['安全', 'https://puresoft.example/help'],
  ])
  assert.deepEqual(opened, ['https://example.com/docs_(v2)', 'https://puresoft.example/help'])

  // Malicious raw HTML remains harmless plain text.
  assert.ok(root.textContent.includes('<script>alert(1)</script>'))
  assert.ok(root.textContent.includes('<img src=x onerror=alert(1)>'))
  assert.ok(root.textContent.includes('<svg onload=alert(1)>'))

  // Invalid fence language token is not written to data-lang.
  const preCode = root.queryAll(el => el.tag === 'pre')[0].childNodes[0] as FakeElement
  assert.equal(preCode.getAttribute('data-lang'), null)
})

test('renders a complete notice with heading, table and blockquote accurately', () => {
  const notice = [
    '### Puresoft Chat 频道协作通知',
    '',
    '插件支持使用 **Personal Key**（`psc_...`）登录，并在侧边栏中完成实时聊天与群聊协作。',
    '',
    '以下为示例频道的成员角色分配：',
    '',
    '| 昵称 | 用户名 | 频道角色 |',
    '| --- | --- | --- |',
    '| Alice | `alice` | `owner` |',
    '| Bob | `bob` | `maintainer` |',
    '| Charlie | `charlie` | `reviewer` |',
    '| 🚀 Studio Bot | `studio_bot` | `assistant` |',
    '',
    '> **使用提示**',
    '> - 可在客户端的 **设置 → 账号安全** 中管理个人的 **Personal Key**（生成 / 重新生成 / 吊销）。',
    '> - Orca 侧边栏聊天插件使用 **Personal Key** 直接登录即可。',
  ].join('\n')

  const root = render(notice)
  const top = elements(root)
  assert.deepEqual(top.map(e => e.tag), ['h3', 'p', 'p', 'div', 'blockquote'])
  assert.equal(top[0].className, 'heading h3')
  assert.equal(top[0].textContent, 'Puresoft Chat 频道协作通知')
  assert.equal(top[1].queryAll(e => e.tag === 'code')[0].textContent, 'psc_...')

  const tableRows = top[3].queryAll(e => e.tag === 'tr')
  assert.equal(tableRows.length, 5)
  assert.equal(top[3].queryAll(e => e.tag === 'code').length, 8)

  const quoteChildren = elements(top[4])
  assert.deepEqual(quoteChildren.map(e => e.tag), ['p', 'ul'])
  assert.equal(elements(quoteChildren[1]).length, 2)
})

test('adjacent messages in a turn keep their own tables and code fences', () => {
  const first = render('| 状态 | 数量 |\n| --- | ---: |\n| **已读** | 4 |\n\n```ts\nconst count = 4')
  const second = render('| 预览 | 宽度 |\n| --- | --- |\n| `image.png` | 68 |')
  assert.deepEqual(elements(first).map(el => el.tag), ['div', 'pre'])
  assert.equal(first.queryAll(el => el.tag === 'strong')[0].textContent, '已读')
  assert.equal(first.queryAll(el => el.tag === 'pre')[0].textContent.trim(), 'const count = 4')
  assert.equal(elements(second)[0].className, 'md-table-wrap')
  assert.equal(second.queryAll(el => el.tag === 'code')[0].textContent, 'image.png')
})
