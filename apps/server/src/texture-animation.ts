import type { TextureAnimation } from './types.js';

export function textureAnimation(metadata: any, edition: 'java' | 'bedrock'): TextureAnimation | undefined {
  const a = edition === 'java' ? metadata?.animation : metadata;
  if (!a || typeof a !== 'object') return;
  const duration = edition === 'java' ? a.frametime ?? 1 : a.ticks_per_frame ?? 1;
  if (!Number.isInteger(duration) || duration < 1 || duration > 1200) return;
  const result: TextureAnimation = { ticksPerFrame: duration };
  if (edition === 'java') for (const field of ['width', 'height'] as const) {
    if (a[field] !== undefined) { if (!Number.isInteger(a[field]) || a[field] < 1 || a[field] > 16384) return; result[field] = a[field]; }
  }
  if (a.frames !== undefined) {
    if (!Array.isArray(a.frames) || !a.frames.length || a.frames.length > 4096) return;
    const frames = a.frames.map((f: any) => typeof f === 'number' ? { index:f, time:duration } : { index:f?.index, time:f?.time ?? duration });
    if (frames.some((f: any) => !Number.isInteger(f.index) || f.index < 0 || f.index > 65535 || !Number.isInteger(f.time) || f.time < 1 || f.time > 1200)) return;
    result.frames = frames;
  }
  return result;
}
