import { useLayoutEffect, useRef, useState } from 'react';
import { useDispatch, type Pane } from '../lib/store';
import { md } from '../lib/markdown';
import { PaneHeader } from './PaneHeader';
import * as I from './Icons';

interface Props { pane: Pane; parentTitle?: string; focused: boolean; maximized: boolean }

export function ReportPane({ pane, parentTitle, focused, maximized }: Props) {
  const d = useDispatch();
  const scroller = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  const doc = pane.doc ?? '';
  const words = doc.split(/\s+/).filter(Boolean).length;

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pane.status === 'streaming') el.scrollTop = el.scrollHeight;
  }, [doc, pane.status]);

  const exportMd = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([doc], { type: 'text/markdown' }));
    a.download = `${pane.title.replace(/[^\w-]+/g, '_')}.md`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <section
      className={`pane report${focused ? ' focused' : ''}`}
      style={{ '--h': pane.hue } as React.CSSProperties}
      data-pane={pane.id}
      tabIndex={-1}
      onMouseDown={() => !focused && d({ type: 'focus', id: pane.id })}
    >
      <PaneHeader pane={pane} parentTitle={parentTitle} maximized={maximized}>
        <span className="model">{words} words</span>
      </PaneHeader>
      <div className="doc-toolbar">
        <button className="btn sm" onClick={() => { navigator.clipboard?.writeText(doc); setCopied(true); setTimeout(() => setCopied(false), 1200); }}>
          {copied ? <I.Check /> : <I.Copy />} {copied ? 'Copied' : 'Copy'}
        </button>
        <button className="btn sm" onClick={exportMd}><I.Download /> Export .md</button>
      </div>
      <div className="doc" ref={scroller}>
        <article className={`md prose${pane.status === 'streaming' ? ' streaming' : ''}`} dangerouslySetInnerHTML={{ __html: md(doc) }} />
      </div>
    </section>
  );
}
