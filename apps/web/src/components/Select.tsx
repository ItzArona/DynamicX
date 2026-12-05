import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { KeyboardEvent, ReactNode } from 'react';
import { usePresence } from './motion';

export interface SelectOption { value: string; label: string; description?: string; badges?: ReactNode }
interface Props { id?: string; label: string; icon?: ReactNode; value: string; options: SelectOption[]; onChange: (value: string) => void; disabled?: boolean; className?: string }
export function Select({id, label, icon, value, options, onChange, disabled = false, className = ''}: Props) {
  const unique = useId(), controlId = id || `select-${unique}`, labelId = `${controlId}-label`, listId = `${controlId}-list`;
  const trigger = useRef<HTMLButtonElement>(null), list = useRef<HTMLDivElement>(null), search = useRef({text:'', at:0});
  const [open, setOpen] = useState(false), [active, setActive] = useState(0);
  const [position, setPosition] = useState({left:0, top:0, width:0, maxHeight:260});
  const present = usePresence(open, 140);
  const selected = options.find(option => option.value === value);
  const selectedIndex = Math.max(0, options.findIndex(option => option.value === value));
  const expand = (index = selectedIndex) => { if (disabled || !options.length) return; setActive(Math.max(0, Math.min(index, options.length - 1))); setOpen(true); };
  const choose = (index: number) => {
    const option = options[index];
    if (!option || disabled) return;
    setOpen(false); trigger.current?.focus();
    if (option.value !== value) onChange(option.value);
  };
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  useEffect(() => { setActive(current => Math.min(current, Math.max(0, options.length - 1))); }, [options.length]);
  useLayoutEffect(() => {
    if (!open || !trigger.current) return;
    const reposition = () => {
      const rect = trigger.current!.getBoundingClientRect(), margin = 10, gap = 6;
      const roomBelow = window.innerHeight - rect.bottom - margin - gap, roomAbove = rect.top - margin - gap;
      const estimated = Math.min(options.length * 53 + 10, 300);
      const above = roomBelow < Math.min(estimated, 170) && roomAbove > roomBelow;
      const maxHeight = Math.max(60, Math.min(300, above ? roomAbove : roomBelow));
      const height = Math.min(estimated, maxHeight), width = Math.min(Math.max(rect.width, 220), window.innerWidth - margin * 2);
      setPosition({left:Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin)), top:above ? Math.max(margin, rect.top - gap - height) : rect.bottom + gap, width, maxHeight});
    };
    reposition();
    const scroll = (event: Event) => { if (!list.current?.contains(event.target as Node)) reposition(); };
    window.addEventListener('resize', reposition); document.addEventListener('scroll', scroll, true);
    const closeOutside = (event: PointerEvent | FocusEvent) => {
      if (!trigger.current?.contains(event.target as Node) && !list.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', closeOutside); document.addEventListener('focusin', closeOutside);
    return () => { window.removeEventListener('resize', reposition); document.removeEventListener('scroll', scroll, true); document.removeEventListener('pointerdown', closeOutside); document.removeEventListener('focusin', closeOutside); };
  }, [open, options.length]);
  useEffect(() => { if (open) list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({block:'nearest'}); }, [active, open, present]);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled || !options.length) return;
    const key = event.key;
    if (['ArrowDown','ArrowUp','Home','End','Enter',' ','Escape'].includes(key)) event.preventDefault();
    if (key === 'Escape') { if (open) {event.stopPropagation(); setOpen(false);} return; }
    if (key === 'Tab') { setOpen(false); return; }
    if (key === 'Enter' || key === ' ') { if (open) choose(active); else expand(); return; }
    if (key === 'Home') { if (!open) expand(0); else setActive(0); return; }
    if (key === 'End') { if (!open) expand(options.length - 1); else setActive(options.length - 1); return; }
    if (key === 'ArrowDown' || key === 'ArrowUp') { if (!open) expand(); else setActive(index => (index + (key === 'ArrowDown' ? 1 : -1) + options.length) % options.length); return; }
    if (key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
      const now = Date.now(); search.current = {text:(now - search.current.at < 700 ? search.current.text : '') + key.toLocaleLowerCase(), at:now};
      const index = options.findIndex(option => option.label.toLocaleLowerCase().startsWith(search.current.text));
      if (index >= 0) { if (!open) expand(index); else setActive(index); }
    }
  };
  return <div className={`custom-select ${className}`}>
    <label id={labelId} htmlFor={controlId}>{icon}{label}</label>
    <button ref={trigger} id={controlId} className="select-trigger" type="button" role="combobox" aria-labelledby={labelId} aria-expanded={open} aria-haspopup="listbox" aria-controls={listId} aria-activedescendant={open ? `${listId}-${active}` : undefined} disabled={disabled} onKeyDown={onKeyDown} onClick={() => open ? setOpen(false) : expand()}>
      <span>{selected?.label || '请选择'}</span><svg viewBox="0 0 20 20" width="15" height="15" fill="none" aria-hidden="true"><path d="m5 8 5 5 5-5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
    </button>
    {present && createPortal(<div ref={list} id={listId} role="listbox" aria-labelledby={labelId} aria-hidden={!open || undefined} inert={!open} className="select-menu" data-open={open} style={position} onPointerDown={event => event.preventDefault()}>
      {options.map((option, index) => <div id={`${listId}-${index}`} key={option.value} role="option" aria-selected={option.value === value} data-index={index} data-value={option.value} data-active={index === active} className="select-option" onPointerMove={() => setActive(index)} onClick={() => choose(index)}>
        <div><span>{option.label}</span>{option.badges}{option.description && <small>{option.description}</small>}</div>
        {option.value === value && <svg viewBox="0 0 20 20" width="15" height="15" fill="none" aria-hidden="true"><path d="m4 10 4 4 8-8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg>}
      </div>)}
    </div>, document.body)}
  </div>;
}
