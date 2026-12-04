import { fileURLToPath } from 'node:url';
const entry=fileURLToPath(new URL('../apps/server/dist/index.js',import.meta.url));
console.log(JSON.stringify({mcpServers:{dynamicx:{command:process.execPath,args:[entry,'--stdio']}}},null,2));
