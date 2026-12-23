import { useEffect, useRef, useState } from 'react';
import type { MemoryChange } from '../../server/types';
import { useDispatch, type Pane } from '../lib/store';
import { changeMemory, getNodes, memoryOp, useNodeValue } from '../lib/nodes';
import { discardMemoryDraft, memoryDrafts, originalText, type MemoryDraft } from '../lib/memoryDraft';
import { md } from '../lib/markdown';
import { PaneHeader } from './PaneHeader';
import * as I from './Icons';

interface Props { pane: Pane; parentTitle?: string; focused: boolean; maximized: boolean; wsNode?: string }
interface Listing {
  editable?: boolean;
  files: { path: string; size: number; builtin?: boolean }[];
  versions: { sha: string; at: string; subject: string }[];
}

const CORE: Record<string, string> = { 'USER.md': 'About you', 'MEMORY.md': 'General facts', 'SOUL.md': 'Instructions' };
const GROUPS: [string, (p: string) => boolean][] = [
  ['Always loaded', p => p in CORE],
  ['Wiki', p => p.startsWith('wiki/')],
  ['Skills', p => p.startsWith('skills/')],
  ['Other', () => true],
];

function notePath(title: string) {
  const name = title.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}_]+/gu, '-').replace(/^-|-$/g, '');
  return name ? 'wiki/' + name + '.md' : '';
}

export function MemoryPane({ pane, parentTitle, focused, maximized, wsNode }: Props) {
  const d = useDispatch();
  const [draft, setDraft] = useState(() => memoryDrafts.get(pane.id));
  // Never send an edit to a fallback node if the original connection goes away.
  const [nodeId] = useState(() => { const nodes = getNodes(); return draft?.node ?? wsNode ?? nodes.find(n => n.id === 'local')?.id ?? nodes[0]?.id ?? 'local'; });
  // Only what the pane shows of its node, so the stats ticks don't re-render it (and its Markdown).
  const online = useNodeValue((nodes) => nodes.find(n => n.id === nodeId)?.state === 'online');
  const nodeName = useNodeValue((nodes) => nodes.find(n => n.id === nodeId)?.name);
  const [list, setList] = useState<Listing>();
  const [tab, setTab] = useState<'files' | 'versions'>('files');
  const [path, setPath] = useState(draft?.original !== undefined ? draft.path : 'USER.md');
  const [sha, setSha] = useState('');
  const [body, setBody] = useState<string>();
  const [err, setErr] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const editor = useRef<HTMLTextAreaElement>(null);
  const files = list?.files ?? [];
  const file = files.find(f => f.path === path);
  const version = list?.versions.find(v => v.sha === sha);
  const selected = tab === 'files' ? file?.path : version?.sha;
  const refresh = () => { setBody(undefined); setErr(''); setRevision(r => r + 1); };
  const editing = draft?.original !== undefined;
  const creating = draft && !editing && !draft.path;
  const target = draft && (draft.path || notePath(draft.title));
  const fact = draft?.line !== undefined;
  const canSave = online && !busy && draft && target && draft.text !== originalText(draft)
    && ((editing && !fact) || !!draft.text.trim());

  useEffect(() => {
    if (!online) return;
    let live = true;
    memoryOp<Listing>(nodeId, 'browse').then(data => {
      if (!live) return;
      setList(data);
      setPath(p => data.files.some(f => f.path === p) ? p : data.files[0]?.path ?? '');
      setSha(s => data.versions.some(v => v.sha === s) ? s : data.versions[0]?.sha ?? '');
    }, e => { if (live) setErr(e.message); });
    return () => { live = false; };
  }, [nodeId, online, revision]);

  useEffect(() => {
    if (!online || !selected || draft) return;
    let live = true;
    setErr('');
    setBody(undefined);
    memoryOp<string>(nodeId, tab === 'files' ? 'view' : 'diff', selected).then(
      text => { if (live) setBody(text); }, e => { if (live) setErr(e.message); });
    return () => { live = false; };
  }, [nodeId, online, tab, selected, revision, !!draft]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 3000);
    return () => clearTimeout(timer);
  }, [notice]);

  const update = (next: MemoryDraft) => {
    memoryDrafts.set(pane.id, next);
    setDraft(next);
    setErr('');
    setNotice('');
  };
  const cancel = () => {
    if (busy || !discardMemoryDraft(pane.id)) return false;
    setDraft(undefined);
    setErr('');
    setNotice('');
    return true;
  };
  const select = (next: typeof tab, key?: string) => {
    if (!cancel()) return;
    if (key) (next === 'files' ? setPath : setSha)(key);
    setTab(next);
  };
  const apply = async (change: MemoryChange, deleted = change.action === 'delete') => {
    if (!online || busy) return;
    setBusy(true);
    setErr('');
    try {
      await changeMemory(nodeId, change);
      memoryDrafts.delete(pane.id);
      setDraft(undefined);
      setTab('files');
      setPath(change.action === 'delete' ? 'USER.md' : change.path);
      setSha('');
      setNotice(deleted ? 'Memory deleted' : 'Memory saved');
      refresh();
    } catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  };
  const save = () => {
    if (!canSave || !draft || !target) return;
    if (draft.original !== undefined) {
      let text = draft.text;
      if (draft.line !== undefined) {
        const lines = draft.original.split('\n');
        lines[draft.line] = lines[draft.line].slice(0, 2) + text.trim();
        text = lines.join('\n');
      } else if (!text.trim() && !confirm('Clear all the contents of ' + target + '?')) return;
      void apply({ action: 'update', path: target, original: draft.original, text });
    } else if (creating) {
      void apply({ action: 'create', path: target, text: '# ' + draft.title.trim() + '\n\n' + draft.text.trim() });
    } else {
      void apply({ action: 'append', path: target, text: '- ' + draft.text.trim().replace(/^[-*] /, '') });
    }
  };
  const restore = async () => {
    if (!version || !confirm('Restore ALL memory files to just before ' + version.sha + ' (“' + version.subject + '”)?\n\nThis also reverses later changes. The restore creates a new version.')) return;
    setBusy(true);
    try {
      setNotice(await memoryOp<string>(nodeId, 'restore', version.sha));
      setSha('');
      refresh();
    } catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  };

  const masked = body && /\[(?:private key |token )?redacted\]/.test(body);
  const editable = list?.editable && file && !file.builtin && !body?.includes('[private key redacted]');
  const removable = /^(wiki|skills)\//.test(path) && path !== 'wiki/index.md';
  const seen = new Set<string>();
  return (
    <section className={'pane artifacts memory' + (focused ? ' focused' : '')}
      style={{ '--h': pane.hue } as React.CSSProperties} data-pane={pane.id} tabIndex={-1}
      onMouseDown={() => !focused && d({ type: 'focus', id: pane.id })}
      onKeyDown={e => {
        if (!draft || e.nativeEvent.isComposing) return;
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(); }
        if (e.key === 'Escape') { e.preventDefault(); cancel(); }
      }}>
      <PaneHeader pane={pane} parentTitle={parentTitle} maximized={maximized}>
        <span className="model">{nodeName || nodeId} · {files.length} files</span>
      </PaneHeader>
      <div className={'art-body' + (draft ? ' editing' : '')}>
        <div className="mem-nav">
          <div className="mem-tabs">
            <button className={tab === 'files' ? 'active' : ''} onClick={() => select('files')}>Files</button>
            <button className={tab === 'versions' ? 'active' : ''} onClick={() => select('versions')}>Versions</button>
            <button title="Reload memory" aria-label="Reload memory" disabled={busy || !online} onClick={() => { if (cancel()) refresh(); }}>↻</button>
          </div>
          <button className="btn mem-new" disabled={!online || busy || !list?.editable || !!draft}
            onClick={() => { setTab('files'); update({ node: nodeId, path: '', title: '', text: '' }); }}>
            <I.Plus width={14} height={14} /> New memory
          </button>
          <div className="art-list">
            {tab === 'files' && GROUPS.map(([label, test]) => {
              const items = files.filter(f => !seen.has(f.path) && test(f.path));
              items.forEach(f => seen.add(f.path));
              return items.length > 0 && <div key={label}>
                <div className="side-label">{label}</div>
                {items.map(f => <button key={f.path} title={f.path}
                  className={'art-file' + (path === f.path && (!draft || editing) ? ' active' : '')}
                  onClick={() => select('files', f.path)}>
                  <span className="art-name">{CORE[f.path] ?? f.path.replace(/^(wiki|skills)\//, '')}</span>
                  {CORE[f.path] && <span className="art-meta">{f.path}</span>}
                  {f.builtin && <span className="art-meta">Built in</span>}
                </button>)}
              </div>;
            })}
            {tab === 'versions' && list?.versions.map(v => (
              <button key={v.sha} className={'art-file' + (sha === v.sha ? ' active' : '')} onClick={() => select('versions', v.sha)} title={v.subject}>
                <span className="art-name">{v.subject.replace(/^(memory|dream): /, '')}</span>
                <span className="art-meta">{v.sha} · {v.at}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="art-view">
          {!online && <div className="art-empty">Node offline.{draft && ' Your draft is still here.'}</div>}
          {online && list && !list.editable && <div className="art-empty">Restart this node with the updated Ankr build to enable editing.</div>}
          {err && <div className="mem-error" role="alert">{err}</div>}
          {notice && <div className="mem-success" role="status">{notice}</div>}
          {draft ? <>
            <div className="doc-toolbar">
              {editing ? <span className="art-path" title={draft.path}>{draft.path}</span> :
                <select aria-label="Save memory to" value={draft.path} disabled={busy} onChange={e => update({ ...draft, path: e.target.value })}>
                  <option value="">Wiki note</option>
                  {Object.entries(CORE).map(([p, label]) => <option key={p} value={p}>{label}</option>)}
                </select>}
              <button className="btn ghost" disabled={busy} onClick={cancel}>Cancel</button>
              <button className="btn primary" title="Save memory (Ctrl+S)" disabled={!canSave} onClick={save}>{busy ? 'Saving…' : 'Save'}</button>
            </div>
            {creating && <input className="mem-title" aria-label="Note title" autoFocus value={draft.title} disabled={busy}
              placeholder="Note title" maxLength={70} onChange={e => update({ ...draft, title: e.target.value })}
              onKeyDown={e => { if (e.key === 'Enter') editor.current?.focus(); }} />}
            <textarea ref={editor} autoFocus={editing} className="mem-editor" aria-label="Memory text" value={draft.text}
              disabled={busy} placeholder="What should Ankr remember?" onChange={e => update({ ...draft, text: e.target.value })} />
            <div className="mem-hint">{creating ? target || 'Use a title with letters or numbers.' :
              editing && !fact && masked ? 'Keep masked lines unchanged' : CORE[draft.path] ? 'Loaded in every chat' : 'Markdown'}<span>Ctrl + S</span></div>
          </> : !selected || body === undefined ? (
            online && !err && <div className="art-empty">{tab === 'versions' && list && !list.versions.length ? 'No versions available.' : 'Loading…'}</div>
          ) : tab === 'files' ? <>
            <div className="doc-toolbar">
              <span className="art-path" title={path}>{path}</span>
              {editable ? <>
                {removable && <button className="btn ghost mem-delete" disabled={busy || !online} onClick={() => {
                  if (confirm('Delete ' + path + '?' + (list?.versions.length ? '\n\nYou can recover it from Versions.' : ''))) void apply({ action: 'delete', path, original: body });
                }}>Delete</button>}
                <button className="btn" disabled={busy || !online} onClick={() => update({ node: nodeId, path, original: body, title: '', text: body })}>Edit</button>
              </> : <span className="art-meta">{masked ? 'Masked · read only' : 'Read only'}</span>}
            </div>
            <div key={path} className="art-scroll">
              {body.trim() ? <div className="md art-md" dangerouslySetInnerHTML={{ __html: md(body, false, !!(editable && online && !busy && CORE[path])) }}
                onClick={e => {
                  const button = (e.target as Element).closest('.fact-actions button');
                  if (!button) return;
                  const line = Number(button.parentElement?.dataset.line);
                  const lines = body.split('\n');
                  const text = lines[line].slice(2);
                  if (button.classList.contains('mem-delete')) {
                    if (!confirm('Delete this memory?\n\n' + text)) return;
                    lines.splice(line, 1);
                    void apply({ action: 'update', path, original: body, text: lines.join('\n') }, true);
                  } else update({ node: nodeId, path, original: body, text, title: '', line });
                }} /> : <div className="art-empty">No saved text.</div>}
            </div>
          </> : <>
            <div className="doc-toolbar">
              <span className="art-path">{sha}</span>
              <button className="btn" disabled={busy || !online} onClick={restore}>Restore before version</button>
            </div>
            <pre key={sha} className="mem-diff art-scroll">{body.split('\n').map((l, i) => <span key={i} className={l.startsWith('+') && !l.startsWith('+++') ? 'add' : l.startsWith('-') && !l.startsWith('---') ? 'del' : l.startsWith('@@') ? 'hunk' : ''}>{l}{'\n'}</span>)}</pre>
          </>}
        </div>
      </div>
    </section>
  );
}
