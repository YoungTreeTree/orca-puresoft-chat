export interface MarkdownOptions {
  doc?: Document
  createLink?: (url: string) => HTMLButtonElement
}

type CellAlign = 'left' | 'center' | 'right'

const MAX_BLOCKQUOTE_DEPTH = 5
const MAX_INLINE_DEPTH = 6
const ESCAPABLE = new Set('\\`*_{}[]()#+-.!|~')

export function parseSafeHttpsUrl(raw: string): string | null {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password) return null
    return url.href
  } catch {
    return null
  }
}

function makeElement<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  cls = '',
  text = '',
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag)
  if (cls) node.className = cls
  if (text) node.textContent = text
  return node
}

function findCodeSpanEnd(text: string, start: number, ticks: number): number {
  let i = start
  while (i < text.length) {
    if (text[i] === '`') {
      let run = 0
      while (i + run < text.length && text[i + run] === '`') run++
      if (run === ticks) return i
      i += run
      continue
    }
    i++
  }
  return -1
}

function parseLinkAt(text: string, start: number): { label: string; url: string; end: number } | null {
  let i = start + 1
  let bracketDepth = 1
  while (i < text.length && bracketDepth > 0) {
    const ch = text[i]
    if (ch === '\\' && i + 1 < text.length) { i += 2; continue }
    if (ch === '`') {
      let run = 0
      while (i + run < text.length && text[i + run] === '`') run++
      const close = findCodeSpanEnd(text, i + run, run)
      if (close !== -1) { i = close + run; continue }
      i += run
      continue
    }
    if (ch === '[') bracketDepth++
    else if (ch === ']') bracketDepth--
    if (bracketDepth > 0) i++
  }
  if (bracketDepth !== 0 || text[i] !== ']' || text[i + 1] !== '(') return null
  const label = text.slice(start + 1, i)
  if (!label || label.length > 256 || label.includes('\n')) return null

  let j = i + 2
  let parenDepth = 1
  while (j < text.length && parenDepth > 0) {
    const ch = text[j]
    if (/\s/.test(ch)) return null
    if (ch === '(') parenDepth++
    else if (ch === ')') parenDepth--
    if (parenDepth > 0) j++
  }
  if (parenDepth !== 0 || text[j] !== ')') return null
  const rawUrl = text.slice(i + 2, j)
  if (!rawUrl) return null
  return { label, url: rawUrl, end: j + 1 }
}

function findDelimitedEnd(text: string, start: number, marker: string): number {
  const len = marker.length
  const ch = marker[0]
  if (start >= text.length || /\s/.test(text[start])) return -1
  let i = start
  while (i <= text.length - len) {
    const cur = text[i]
    if (cur === '\\' && i + 1 < text.length) { i += 2; continue }
    if (cur === '`') {
      let run = 0
      while (i + run < text.length && text[i + run] === '`') run++
      const close = findCodeSpanEnd(text, i + run, run)
      if (close !== -1) { i = close + run; continue }
      i += run
      continue
    }
    if (text[i] === ch) {
      let run = 0
      while (i + run < text.length && text[i + run] === ch) run++
      const prev = i > start ? text[i - 1] : ''
      if (prev && !/\s/.test(prev)) {
        if (run === len) return i
        if (ch === '*' && run === 3 && len < 3) return i + run - len
      }
      i += run
      continue
    }
    i++
  }
  return -1
}

function renderInline(
  doc: Document,
  target: HTMLElement,
  text: string,
  options: MarkdownOptions,
  depth = 0,
  insideLink = false,
) {
  let plain = ''
  const flush = () => {
    if (plain) {
      target.append(doc.createTextNode(plain))
      plain = ''
    }
  }

  let i = 0
  while (i < text.length) {
    const ch = text[i]

    if (ch === '\\' && i + 1 < text.length && ESCAPABLE.has(text[i + 1])) {
      plain += text[i + 1]
      i += 2
      continue
    }

    if (ch === '`') {
      let run = 0
      while (i + run < text.length && text[i + run] === '`') run++
      const close = findCodeSpanEnd(text, i + run, run)
      if (close !== -1 && close > i + run) {
        let content = text.slice(i + run, close)
        if (content.length >= 2 && content.startsWith(' ') && content.endsWith(' ') && /[^ ]/.test(content)) {
          content = content.slice(1, -1)
        }
        flush()
        target.append(makeElement(doc, 'code', '', content))
        i = close + run
        continue
      }
      plain += text.slice(i, i + run)
      i += run
      continue
    }

    if (ch === '[' && !insideLink && depth < MAX_INLINE_DEPTH) {
      const parsed = parseLinkAt(text, i)
      if (parsed) {
        const safeUrl = parseSafeHttpsUrl(parsed.url)
        if (safeUrl) {
          flush()
          const button = options.createLink
            ? options.createLink(safeUrl)
            : (() => {
              const btn = makeElement(doc, 'button', 'link')
              btn.type = 'button'
              btn.title = safeUrl
              return btn
            })()
          renderInline(doc, button, parsed.label, options, depth + 1, true)
          target.append(button)
          i = parsed.end
          continue
        }
      }
    }

    if ((ch === '*' || ch === '~') && depth < MAX_INLINE_DEPTH) {
      let matched = false
      const candidates = ch === '*' ? ['***', '**', '*'] : ['~~']
      for (const marker of candidates) {
        if (!text.startsWith(marker, i)) continue
        const before = i > 0 ? text[i - 1] : ''
        if (before === ch) continue
        const close = findDelimitedEnd(text, i + marker.length, marker)
        if (close !== -1) {
          flush()
          const inner = text.slice(i + marker.length, close)
          if (marker === '***') {
            const strong = makeElement(doc, 'strong')
            const em = makeElement(doc, 'em')
            renderInline(doc, em, inner, options, depth + 1, insideLink)
            strong.append(em)
            target.append(strong)
          } else {
            const tag = marker === '**' ? 'strong' : marker === '*' ? 'em' : 's'
            const el = makeElement(doc, tag)
            renderInline(doc, el, inner, options, depth + 1, insideLink)
            target.append(el)
          }
          i = close + marker.length
          matched = true
          break
        }
      }
      if (matched) continue
    }

    plain += ch
    i++
  }

  flush()
}

function hasUnescapedPipe(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') { i++; continue }
    if (line[i] === '|') return true
  }
  return false
}

export function splitTableRow(line: string): string[] | null {
  const trimmed = line.trim()
  if (!trimmed || !hasUnescapedPipe(trimmed)) return null

  let start = 0
  let end = trimmed.length
  if (trimmed[0] === '|') start = 1

  // Strip a single trailing pipe only if it is NOT escaped (count preceding backslashes).
  if (end > start && trimmed[end - 1] === '|') {
    let slashes = 0
    for (let k = end - 2; k >= start && trimmed[k] === '\\'; k--) slashes++
    if (slashes % 2 === 0) end--
  }

  const cells: string[] = []
  let current = ''
  for (let i = start; i < end; i++) {
    const ch = trimmed[i]
    if (ch === '\\' && i + 1 < end) {
      if (trimmed[i + 1] === '|') {
        current += '|'
        i++
        continue
      }
      // Preserve other backslash sequences for inline rendering (including `\\`).
      current += ch + trimmed[i + 1]
      i++
      continue
    }
    if (ch === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  cells.push(current.trim())
  return cells
}

function parseTableAlignments(line: string): (CellAlign | undefined)[] | null {
  const cells = splitTableRow(line)
  if (!cells || !cells.length) return null
  const alignments: (CellAlign | undefined)[] = []
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) return null
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    if (left && right) alignments.push('center')
    else if (right) alignments.push('right')
    else if (left) alignments.push('left')
    else alignments.push(undefined)
  }
  return alignments
}

interface TableHeader {
  headers: string[]
  alignments: (CellAlign | undefined)[]
}

function matchTableStart(lines: string[], index: number): TableHeader | null {
  if (index + 1 >= lines.length) return null
  const headers = splitTableRow(lines[index])
  if (!headers || !headers.length) return null
  const alignments = parseTableAlignments(lines[index + 1])
  if (!alignments || alignments.length !== headers.length) return null
  return { headers, alignments }
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/
const HORIZONTAL_RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const BLOCKQUOTE_LINE = /^ {0,3}> ?(.*)$/
const UNORDERED_ITEM = /^( *)([-*+])[ \t]+(.*)$/
const ORDERED_ITEM = /^( *)(\d{1,9})([.)])[ \t]+(.*)$/

function isFenceOpen(line: string): { char: string; len: number; info: string } | null {
  const match = FENCE_OPEN.exec(line)
  if (!match) return null
  const marker = match[1]
  const info = match[2].trim()
  if (marker[0] === '`' && info.includes('`')) return null
  return { char: marker[0], len: marker.length, info }
}

function isFenceClose(line: string, char: string, len: number): boolean {
  const trimmed = line.replace(/^ {0,3}/, '').trimEnd()
  if (trimmed.length < len) return false
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== char) return false
  }
  return true
}

function matchListItem(line: string, maxIndent = 3): {
  ordered: boolean
  indent: number
  start: number
  text: string
} | null {
  const u = UNORDERED_ITEM.exec(line)
  if (u && u[1].length <= maxIndent) {
    return { ordered: false, indent: u[1].length, start: 1, text: u[3] }
  }
  const o = ORDERED_ITEM.exec(line)
  if (o && o[1].length <= maxIndent) {
    return { ordered: true, indent: o[1].length, start: Number(o[2]), text: o[4] }
  }
  return null
}

function isBlockStarter(lines: string[], index: number): boolean {
  const line = lines[index]
  if (!line.trim()) return true
  if (isFenceOpen(line)) return true
  if (HEADING.test(line)) return true
  if (HORIZONTAL_RULE.test(line)) return true
  if (BLOCKQUOTE_LINE.test(line)) return true
  if (matchListItem(line, 3)) return true
  if (matchTableStart(lines, index)) return true
  return false
}

function appendInlineLines(
  doc: Document,
  target: HTMLElement,
  lines: string[],
  options: MarkdownOptions,
) {
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) target.append(makeElement(doc, 'br'))
    renderInline(doc, target, lines[i], options)
  }
}

function parseList(
  doc: Document,
  lines: string[],
  startIndex: number,
  baseIndent: number,
  ordered: boolean,
  options: MarkdownOptions,
  quoteDepth: number,
): { element: HTMLElement; nextIndex: number } {
  const list = makeElement(doc, ordered ? 'ol' : 'ul')
  const firstItem = matchListItem(lines[startIndex], baseIndent)
  if (ordered && firstItem && firstItem.start !== 1) {
    list.setAttribute('start', String(firstItem.start))
  }

  let i = startIndex
  while (i < lines.length) {
    const itemMatch = matchListItem(lines[i], baseIndent)
    if (!itemMatch || itemMatch.indent !== baseIndent || itemMatch.ordered !== ordered) break

    const li = makeElement(doc, 'li')
    const itemLines: string[] = [itemMatch.text]
    i++

    while (i < lines.length) {
      const next = lines[i]
      if (!next.trim()) {
        // Peek ahead: if the next non-blank line is another item at this level or indented continuation, keep scanning.
        let peek = i + 1
        while (peek < lines.length && !lines[peek].trim()) peek++
        if (peek < lines.length) {
          const nextItem = matchListItem(lines[peek], baseIndent)
          if (nextItem && nextItem.indent === baseIndent && nextItem.ordered === ordered) {
            i = peek
            break
          }
          const leadingSpaces = /^ */.exec(lines[peek])![0].length
          if (leadingSpaces >= baseIndent + 2) {
            itemLines.push('')
            i++
            continue
          }
        }
        i = peek
        break
      }

      const nextSame = matchListItem(next, baseIndent)
      if (nextSame && nextSame.indent <= baseIndent) break

      const leadingSpaces = /^ */.exec(next)![0].length
      if (leadingSpaces >= baseIndent + 2) {
        itemLines.push(next.slice(baseIndent + 2))
        i++
        continue
      }

      // Stop if another top-level block starts.
      if (isBlockStarter(lines, i)) break

      // Soft continuation line of the current list item.
      itemLines.push(next.trimStart())
      i++
    }

    const hasNestedStructure = itemLines.some((l, idx) =>
      idx > 0 && (
        !l.trim() ||
        matchListItem(l, 3) !== null ||
        isFenceOpen(l) !== null ||
        BLOCKQUOTE_LINE.test(l) ||
        matchTableStart(itemLines, idx) !== null
      ),
    )

    if (hasNestedStructure) {
      // Split leading inline lines before first nested block so simple item text stays crisp.
      let splitAt = 0
      while (
        splitAt < itemLines.length &&
        itemLines[splitAt].trim() &&
        (splitAt === 0 || (
          !matchListItem(itemLines[splitAt], 3) &&
          !isFenceOpen(itemLines[splitAt]) &&
          !BLOCKQUOTE_LINE.test(itemLines[splitAt]) &&
          !matchTableStart(itemLines, splitAt)
        ))
      ) {
        splitAt++
      }
      if (splitAt > 0) {
        const lead = itemLines.slice(0, splitAt)
        appendInlineLines(doc, li, lead, options)
      }
      const rest = itemLines.slice(splitAt)
      if (rest.some(l => l.trim())) {
        renderBlocks(doc, li, rest, options, quoteDepth)
      }
    } else {
      appendInlineLines(doc, li, itemLines, options)
    }

    list.append(li)
  }

  return { element: list, nextIndex: i }
}

function renderBlocks(
  doc: Document,
  parent: DocumentFragment | HTMLElement,
  lines: string[],
  options: MarkdownOptions,
  quoteDepth = 0,
) {
  let i = 0
  while (i < lines.length) {
    const line = lines[i]

    if (!line.trim()) {
      i++
      continue
    }

    // 1. Fenced code block
    const fence = isFenceOpen(line)
    if (fence) {
      const codeLines: string[] = []
      i++
      while (i < lines.length && !isFenceClose(lines[i], fence.char, fence.len)) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      const pre = makeElement(doc, 'pre')
      const code = makeElement(doc, 'code', '', codeLines.join('\n'))
      const lang = fence.info.split(/\s+/)[0]
      if (/^[a-zA-Z0-9_+#.-]{1,32}$/.test(lang)) code.setAttribute('data-lang', lang)
      pre.append(code)
      parent.append(pre)
      continue
    }

    // 2. GFM table
    const tableHeader = matchTableStart(lines, i)
    if (tableHeader) {
      const wrap = makeElement(doc, 'div', 'md-table-wrap')
      const table = makeElement(doc, 'table', 'md-table')
      const thead = makeElement(doc, 'thead')
      const headRow = makeElement(doc, 'tr')
      for (let c = 0; c < tableHeader.headers.length; c++) {
        const th = makeElement(doc, 'th')
        const align = tableHeader.alignments[c]
        if (align) th.setAttribute('data-align', align)
        renderInline(doc, th, tableHeader.headers[c], options)
        headRow.append(th)
      }
      thead.append(headRow)
      table.append(thead)

      i += 2
      const bodyRows: string[][] = []
      while (i < lines.length) {
        const bodyLine = lines[i]
        if (!bodyLine.trim()) break
        if (
          isFenceOpen(bodyLine) ||
          HEADING.test(bodyLine) ||
          BLOCKQUOTE_LINE.test(bodyLine) ||
          HORIZONTAL_RULE.test(bodyLine) ||
          matchListItem(bodyLine, 3)
        ) {
          break
        }
        const cells = splitTableRow(bodyLine)
        if (!cells) break
        bodyRows.push(cells)
        i++
      }

      if (bodyRows.length) {
        const tbody = makeElement(doc, 'tbody')
        for (const cells of bodyRows) {
          const tr = makeElement(doc, 'tr')
          for (let c = 0; c < tableHeader.headers.length; c++) {
            const td = makeElement(doc, 'td')
            const align = tableHeader.alignments[c]
            if (align) td.setAttribute('data-align', align)
            renderInline(doc, td, cells[c] ?? '', options)
            tr.append(td)
          }
          tbody.append(tr)
        }
        table.append(tbody)
      }

      wrap.append(table)
      parent.append(wrap)
      continue
    }

    // 3. ATX Heading
    const heading = HEADING.exec(line)
    if (heading) {
      const level = heading[1].length as 1 | 2 | 3 | 4 | 5 | 6
      const tag = (`h${level}`) as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
      const node = makeElement(doc, tag, `heading h${level}`)
      renderInline(doc, node, heading[2], options)
      parent.append(node)
      i++
      continue
    }

    // 4. Horizontal rule
    if (HORIZONTAL_RULE.test(line)) {
      parent.append(makeElement(doc, 'hr'))
      i++
      continue
    }

    // 5. Blockquote
    if (BLOCKQUOTE_LINE.test(line)) {
      const inner: string[] = []
      while (i < lines.length) {
        const m = BLOCKQUOTE_LINE.exec(lines[i])
        if (!m) break
        inner.push(m[1])
        i++
      }
      const quote = makeElement(doc, 'blockquote')
      if (quoteDepth < MAX_BLOCKQUOTE_DEPTH) {
        renderBlocks(doc, quote, inner, options, quoteDepth + 1)
      } else {
        const p = makeElement(doc, 'p')
        appendInlineLines(doc, p, inner.filter(Boolean), options)
        quote.append(p)
      }
      parent.append(quote)
      continue
    }

    // 6. Lists (unordered / ordered)
    const listItem = matchListItem(line, 3)
    if (listItem) {
      const parsed = parseList(doc, lines, i, listItem.indent, listItem.ordered, options, quoteDepth)
      parent.append(parsed.element)
      i = parsed.nextIndex
      continue
    }

    // 7. Paragraph
    const paraLines: string[] = [line]
    i++
    while (i < lines.length && !isBlockStarter(lines, i)) {
      paraLines.push(lines[i])
      i++
    }
    const p = makeElement(doc, 'p')
    appendInlineLines(doc, p, paraLines, options)
    parent.append(p)
  }
}

export function renderMarkdown(value: string, options: MarkdownOptions = {}): DocumentFragment {
  const doc = options.doc ?? document
  const fragment = doc.createDocumentFragment()
  if (!value) return fragment
  renderBlocks(doc, fragment, value.split(/\r?\n/), options)
  return fragment
}
