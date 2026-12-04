import JavaScriptObfuscator from 'javascript-obfuscator';
import { randomInt } from 'node:crypto';

export function obfuscate(source, target = 'node') {
  return JavaScriptObfuscator.obfuscate(source, {
    target, compact: true, seed: randomInt(1, 0x7fffffff),
    identifierNamesGenerator: 'hexadecimal', renameGlobals: false, renameProperties: false,
    transformObjectKeys: false, ignoreImports: true,
    stringArray: true, stringArrayThreshold: 0.75, stringArrayEncoding: ['base64'],
    stringArrayIndexShift: true, stringArrayRotate: true, stringArrayShuffle: true,
    splitStrings: true, splitStringsChunkLength: 12,
    // Public JSON keys, ESM exports and worker source strings are runtime contracts.
    // No debugger loops or self-modifying code: failures must remain diagnosable.
    controlFlowFlattening: false, deadCodeInjection: false, debugProtection: false,
    selfDefending: false, disableConsoleOutput: false, sourceMap: false,
  }).getObfuscatedCode();
}
