import { useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';

export function Collapsible({title, count, initiallyOpen = false, children}: {title:string;count?:number;initiallyOpen?:boolean;children:ReactNode}) {
  const [open, setOpen] = useState(initiallyOpen), id = useId();
  const button = useRef<HTMLButtonElement>(null), body = useRef<HTMLDivElement>(null);
  const toggle = () => {
    if (open && body.current?.contains(document.activeElement)) button.current?.focus();
    setOpen(value => !value);
  };
  return <section className="sidebar-section" data-open={open}>
    <h2><button ref={button} type="button" className="section-toggle" id={`heading-${id}`} aria-expanded={open} aria-controls={`section-${id}`} onClick={toggle}>
      <span>{title}</span>{count !== undefined && <small>{count}</small>}<svg viewBox="0 0 20 20" width="14" height="14" fill="none" aria-hidden="true"><path d="m7 5 5 5-5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
    </button></h2>
    <div ref={body} className="section-expander" id={`section-${id}`} role="region" aria-labelledby={`heading-${id}`} aria-hidden={!open || undefined} inert={!open}>
      <div className="section-clip"><div className="section-body">{children}</div></div>
    </div>
  </section>;
}
