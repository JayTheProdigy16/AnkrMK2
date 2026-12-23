/** Tiny, dependency-free markdown → HTML for agent output. Escapes everything first. */
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/**
 * Inline markdown. Code spans and links are cut out first (and put back last), so nothing inside
 * them gets formatted: in particular the bare-URL autolinker never runs inside a link's href, which
 * would close the attribute early and let the rest of the URL become attributes of the tag.
 */
const inline = (s: string) => {
  const codes: string[] = [];
  const links: string[] = [];
  const hold = (html: string) => `\u0001${links.push(html) - 1}\u0001`;
  const out = esc(s)
    .replace(/`([^`]+)`/g, (_, c: string) => `\u0000${codes.push(c) - 1}\u0000`)
    // Links: http(s) only, no parentheses or spaces in the URL; the text is already escaped.
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s()&]*(?:&amp;[^\s()&]*)*)\)/g, (_, text: string, url: string) => hold(`<a href="${url}" target="_blank" rel="noreferrer noopener">${text}</a>`))
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/(^|\s)_([^_]+)_(?=\s|$|[.,;:!?)])/g, '$1<em>$2</em>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)\u0001]+[^\s<).,;:!?'"\u0001])/g, (_, pre: string, url: string) => pre + hold(`<a href="${url}" target="_blank" rel="noreferrer noopener">${url}</a>`));
  return out.replace(/\u0001(\d+)\u0001/g, (_, i: string) => links[Number(i)]).replace(/\u0000(\d+)\u0000/g, (_, i: string) => `<code>${codes[Number(i)]}</code>`);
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
