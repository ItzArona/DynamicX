import type { CSSProperties, InputHTMLAttributes } from 'react';
interface Props extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'min' | 'max'> {value:number;min:number;max:number}
export function Range({value, min, max, className = '', style, ...props}: Props) {
  const fill = Math.max(0, Math.min(100, (value - min) / Math.max(1, max - min) * 100));
  return <input {...props} type="range" min={min} max={max} value={value} className={`custom-range ${className}`} style={{...style,'--range-fill':`${fill}%`} as CSSProperties}/>;
}
