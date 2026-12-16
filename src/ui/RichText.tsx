import { Fragment, type ReactNode, useEffect, useState } from 'react';
import { expandPlaceholders } from '@/memory/search';

/**
 * Renders model output as React nodes. No HTML is ever injected: the text is
 * split into paragraphs, lists, code and bold by hand and everything else is
 * plain text, so a reply (or a web page quoted inside one) cannot run markup.
 */
function inline(text: string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    out.push(
      tok.startsWith('`') ? (
        <code key={`${keyBase}-${i++}`} className="rounded bg-raised px-1 py-0.5 font-mono text-[12px]">{tok.slice(1, -1)}</code>
      ) : (
        <strong key={`${keyBase}-${i++}`} className="font-semibold text-ink">{tok.slice(2, -2)}</strong>
      ),
    );
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function RichText({ text, className }: { text: string; className?: string }) {
  const blocks: ReactNode[] = [];
  const parts = text.replace(/\r/g, '').split(/```/);
  parts.forEach((part, pi) => {
    if (pi % 2 === 1) {
      const body = part.replace(/^[a-zA-Z0-9_-]*\n/, '');
      blocks.push(<pre key={`c${pi}`} className="overflow-x-auto rounded-md border border-line bg-raised p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-words">{body.trimEnd()}</pre>);
      return;
    }
    part.split(/\n{2,}/).forEach((para, bi) => {
      const lines = para.split('\n').filter((l) => l.trim());
      if (!lines.length) return;
      const key = `p${pi}-${bi}`;
      const isList = lines.every((l) => /^\s*([-*•]|\d+[.)])\s+/.test(l));
      if (isList) {
        const ordered = /^\s*\d+[.)]/.test(lines[0]!);
        const items = lines.map((l, li) => <li key={li}>{inline(l.replace(/^\s*([-*•]|\d+[.)])\s+/, ''), `${key}-${li}`)}</li>);
        blocks.push(ordered ? <ol key={key} className="list-decimal space-y-1 pl-5">{items}</ol> : <ul key={key} className="list-disc space-y-1 pl-5">{items}</ul>);
        return;
      }
      const heading = lines.length === 1 && /^#{1,4}\s+/.test(lines[0]!);
      if (heading) {
        blocks.push(<p key={key} className="font-semibold text-ink">{inline(lines[0]!.replace(/^#{1,4}\s+/, ''), key)}</p>);
        return;
      }
      blocks.push(
        <p key={key}>
          {lines.map((l, li) => (
            <Fragment key={li}>
              {li > 0 && <br />}
              {inline(l, `${key}-${li}`)}
            </Fragment>
          ))}
        </p>,
      );
    });
  });
  return <div className={`space-y-2.5 break-words ${className ?? ''}`}>{blocks}</div>;
}

/** Model replies may reference hidden details as {{fact:ID}}. They are filled in here, on the device. */
export function AssistantText({ text }: { text: string }) {
  const [shown, setShown] = useState(text.includes('{{fact:') ? text.replace(/\{\{fact:[^}]+\}\}/g, '…') : text);
  useEffect(() => {
    let alive = true;
    if (!text.includes('{{fact:')) {
      setShown(text);
      return;
    }
    expandPlaceholders(text).then(
      (t) => alive && setShown(t),
      () => alive && setShown(text.replace(/\{\{fact:[^}]+\}\}/g, '[locked]')),
    );
    return () => {
      alive = false;
    };
  }, [text]);
  return <RichText text={shown} />;
}
