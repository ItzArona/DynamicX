import { isAbsolute, relative, resolve, sep } from 'node:path';

export interface PortablePath { base:'app'|'data'|'absolute'; path:string }
export function storePath(path:string,app:string,data:string):PortablePath {
  for(const [base,root] of [['data',data],['app',app]] as const){
    const value=relative(root,path);
    if(!isAbsolute(value)&&value!=='..'&&!value.startsWith('..'+sep))return {base,path:value.split(sep).join('/')||'.'};
  }
  return {base:'absolute',path:resolve(path)};
}
export function restorePath(value:PortablePath,app:string,data:string):string {
  if(!value||typeof value!=='object'||typeof value.path!=='string')throw new Error('DynamicX 资源路径记录无效');
  if(value.base==='absolute'){if(!isAbsolute(value.path))throw new Error('资源绝对路径无效');return value.path;}
  if(!['app','data'].includes(value.base)||isAbsolute(value.path)||/^[a-z]:/i.test(value.path)||value.path.includes('\\')||value.path.split('/').includes('..'))throw new Error('资源相对路径越界');
  const root=value.base==='app'?app:data,target=resolve(root,value.path),within=relative(root,target);
  if(isAbsolute(within)||within==='..'||within.startsWith('..'+sep))throw new Error('资源相对路径越界');
  return target;
}
