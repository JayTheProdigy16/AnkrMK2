import { useEffect, useMemo, useState } from 'react';
import { useDispatch, type Pane } from '../lib/store';
import { listWorkspace, readWorkspaceFile, useFilesVersion, useNodeValue } from '../lib/nodes';
import { md } from '../lib/markdown';
import { PaneHeader } from './PaneHeader';
import type { FileContent, FileEntry } from '../../server/types';
import * as I from './Icons';

interface Props { pane: Pane; parentTitle?: string; focused: boolean; maximized: boolean; wsName?: string; wsNode?: string }

const ext = (p: string) => p.slice(p.lastIndexOf('.') + 1).toLowerCase();
const size = (b: number) => (b < 1024 ? `${b} B` : b < 1024 ** 2 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1024 ** 2).toFixed(1)} MB`);
const ago = (t: number) => {
  const s = (Date.now() - t) / 1000;
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`;
};

/** Browse and preview the files agents wrote in this workspace, on the node that holds them. */
export function ArtifactsPane({ pane, parentTitle, focused, maximized, wsName = 'default', wsNode }: Props) {
  const d = useDispatch();
  const version = useFilesVersion();
  // The node's id only: the pane (and the Markdown it renders) need not follow every stats tick.
  const nodeId = useNodeValue((nodes) => ((wsNode && nodes.find((n) => n.id === wsNode && n.state === 'online')) || nodes.find((n) => n.state === 'online'))?.id);
  const node = nodeId ? { id: nodeId } : undefined;
  const [files, setFiles] = useState<FileEntry[] | null>(null);
  const [file, setFile] = useState<FileContent | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [source, setSource] = useState(false);
  const selected = pane.file;
  const sel = files?.find((f) => f.path === selected);

  useEffect(() => {
    if (!node) return;
    let live = true;
    listWorkspace(node.id, wsName).then((f) => live && (setFiles(f), setErr(null)), (e) => live && setErr(e.message));
    return () => { live = false; };
  }, [node?.id, wsName, version]);

  // Re-read the open file when it changes on disk (its mtime in the listing moves).
  useEffect(() => {
    if (!node || !selected) { setFile(null); return; }
    let live = true;
    readWorkspaceFile(node.id, wsName, selected).then((f) => live && setFile(f), (e) => live && (setFile(null), setErr(e.message)));
    return () => { live = false; };
  }, [node?.id, wsName, selected, sel?.mtime]);

  const select = (path: string) => { setSource(false); d({ type: 'patchPane', id: pane.id, patch: { file: path } }); };

  const download = () => {
    if (!file) return;
    const a = document.createElement('a');
    a.href = file.dataUrl ?? URL.createObjectURL(new Blob([file.text ?? ''], { type: 'text/plain' }));
    a.download = file.path.split('/').pop()!;
    a.click();
  };

  return (
    <section
      className={`pane artifacts${focused ? ' focused' : ''}`}
      style={{ '--h': pane.hue } as React.CSSProperties}
      data-pane={pane.id}
      tabIndex={-1}
      onMouseDown={() => !focused && d({ type: 'focus', id: pane.id })}
    >
      <PaneHeader pane={pane} parentTitle={parentTitle} maximized={maximized}>
        <span className="model">{wsName} · {files?.length ?? 0} files</span>
      </PaneHeader>
      <div className="art-body">
        <div className="art-list">
          {!node && <div className="art-empty">No node connected.</div>}
          {node && files?.length === 0 && <div className="art-empty">Nothing yet. Files agents write in this workspace show up here.</div>}
          {files?.map((f) => (
            <button key={f.path} className={`art-file${f.path === selected ? ' active' : ''}`} onClick={() => select(f.path)} title={f.path}>
              <span className="art-name">{f.path.split('/').pop()}</span>
              <span className="art-meta">{f.path.includes('/') ? `${f.path.slice(0, f.path.lastIndexOf('/'))}/ · ` : ''}{ago(f.mtime)}</span>
            </button>
          ))}
        </div>
        <div className="art-view">
          {file ? (
            <>
              <div className="doc-toolbar">
                <span className="art-path">{file.path}</span>
                <span className="art-size">{size(file.size)}{file.truncated ? ' · showing first 1 MB' : ''}</span>
                <span className="sb-spacer" />
                {file.text != null && ['md', 'markdown', 'html', 'htm', 'csv', 'tsv'].includes(ext(file.path)) && (
                  <button className="btn ghost" onClick={() => setSource(!source)}>{source ? 'Preview' : 'Source'}</button>
                )}
                <button className="btn ghost" onClick={download}><I.Download /> Download</button>
              </div>
              <Preview file={file} source={source} />
            </>
          ) : (
            <div className="art-empty center">{err ?? (files?.length ? 'Pick a file to preview it.' : '')}</div>
          )}
        </div>
      </div>
    </section>
  );
}

function Preview({ file, source }: { file: FileContent; source: boolean }) {
  const e = ext(file.path);
  const text = file.text;
  const table = useMemo(() => (text != null && (e === 'csv' || e === 'tsv') ? parseCsv(text, e === 'tsv' ? '\t' : ',') : null), [text, e]);
  const html = useMemo(() => (text != null && (e === 'md' || e === 'markdown') ? md(text) : undefined), [text, e]);
  if (file.dataUrl) return <div className="art-image"><img src={file.dataUrl} alt={file.path} /></div>;
  if (text == null) return <div className="art-empty center">Binary file ({size(file.size)}). Use Download to open it.</div>;
  if (!source && (e === 'md' || e === 'markdown')) return <div className="art-scroll"><div className="prose md" dangerouslySetInnerHTML={{ __html: html! }} /></div>;
  // Opaque-origin sandbox: scripts run, but can't touch Ankr, its storage or the node connection.
  if (!source && (e === 'html' || e === 'htm')) return <iframe className="art-frame" sandbox="allow-scripts allow-modals" srcDoc={text} title={file.path} />;
  if (!source && table) {
    return (
      <div className="art-scroll">
        <div className="md md-table art-table">
          <table>
            <thead><tr>{table[0].map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
            <tbody>{table.slice(1, 2001).map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
          </table>
        </div>
      </div>
    );
  }
  return <div className="art-scroll"><pre className="art-code">{text}</pre></div>;
}

function parseCsv(s: string, sep: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = '', q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.length ? rows : [[]];
}
