/** Tiny, dependency-free markdown → HTML for agent output. Escapes everything first. */
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Inline markdown. Code spans are cut out first so nothing inside them gets formatted. */
const inline = (s: string) => {
  const codes: string[] = [];
  const out = esc(s)
    .replace(/`([^`]+)`/g, (_, c: string) => `\u0000${codes.push(c) - 1}\u0000`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/(^|\s)_([^_]+)_(?=\s|$|[.,;:!?)])/g, '$1<em>$2</em>')
    // Links: http(s) only; the text is already escaped.
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)&]*(?:&amp;[^\s)&]*)*)\)/g, '<a href="$2" target="_blank" rel="noreferrer noopener">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+[^\s<).,;:!?'"])/g, '$1<a href="$2" target="_blank" rel="noreferrer noopener">$2</a>');
  return out.replace(/\u0000(\d+)\u0000/g, (_, i: string) => `<code>${codes[Number(i)]}</code>`);
};

export function md(src: string, copyCode = false, memoryActions = false): string {
  const block = (lines: string[]) => {
    const pre = '<pre><code>' + esc(lines.join('\n')) + '</code></pre>';
    return copyCode ? '<div class="code-block"><button class="copy-code" type="button" title="Copy code">Copy</button>' + pre + '</div>' : pre;
  };
  const out: string[] = [];
  const lines = src.split('\n');
  let list: 'ul' | 'ol' | null = null;
  let para: string[] = [];
  let code: string[] | null = null;

  const flushPara = () => {
    if (para.length) out.push(`<p>${inline(para.join(' '))}</p>`);
    para = [];
  };
  const closeList = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };

  const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  const isRule = (l?: string) => !!l && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (code) {
      if (line.trimStart().startsWith('```')) {
        out.push(block(code));
        code = null;
      } else code.push(line);
      continue;
    }
    if (line.trimStart().startsWith('```')) {
      flushPara(); closeList(); code = [];
      continue;
    }
    // Table: a pipe row followed by a --- rule row.
    if (line.includes('|') && isRule(lines[i + 1])) {
      flushPara(); closeList();
      const head = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
      i--;
      out.push(`<div class="md-table"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    const h = line.match(/^(#{1,4})\s+(.*)/);
    const ul = line.match(/^\s*[-*]\s+(.*)/);
    const ol = line.match(/^\s*\d+\.\s+(.*)/);
    if (h) {
      flushPara(); closeList();
      out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`);
    } else if (ul || ol) {
      flushPara();
      const kind = ul ? 'ul' : 'ol';
      if (list !== kind) { closeList(); out.push(`<${kind}>`); list = kind; }
      // Only offer one-line edits on standalone facts, never a list with nested content.
      const controls = memoryActions && ul && /^[-*] /.test(line) && !/^\s+\S/.test(lines[i + 1] ?? '') && !line.includes('redacted]')
        ? `<span class="fact-actions" data-line="${i}"><button>Edit</button><button class="mem-delete">Delete</button></span>` : '';
      out.push(`<li>${inline((ul ?? ol)![1])}${controls}</li>`);
    } else if (line.startsWith('> ')) {
      flushPara(); closeList();
      out.push(`<blockquote>${inline(line.slice(2))}</blockquote>`);
    } else if (/^---+$/.test(line.trim())) {
      flushPara(); closeList(); out.push('<hr/>');
    } else if (!line.trim()) {
      flushPara(); closeList();
    } else {
      closeList(); para.push(line);
    }
  }
  if (code) out.push(block(code));
  flushPara(); closeList();
  return out.join('');
}
