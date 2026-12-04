import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { usePresence } from './motion';

export function Message({text, className, icon, role = 'status', onClose}: {text:string;className:string;icon?:ReactNode;role?:'status'|'alert';onClose?:()=>void}) {
  const last = useRef(text), present = usePresence(!!text);
  useEffect(() => { if (text) last.current = text; }, [text]);
  if (!present) return null;
  return <div className={`${className} message-motion`} data-visible={!!text} role={text ? role : undefined} aria-hidden={!text || undefined} inert={!text}>
    {icon}<span>{text || last.current}</span>{onClose && <button type="button" onClick={onClose} aria-label="关闭错误"><svg viewBox="0 0 20 20" width="15" height="15" fill="none" aria-hidden="true"><path d="m5 5 10 10M5 15 15 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg></button>}
  </div>;
}
