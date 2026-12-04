import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { catalog } from './catalog.js';
import { LATEST_VERSION } from './types.js';
import { applicationVersion } from './runtime.js';

export async function startMcp(call:(name:string,args:unknown)=>Promise<any>,port:number){
  const mcp=new McpServer({name:'dynamicx',version:applicationVersion},{instructions:`这是 Minecraft Bedrock 建筑工具，所有建造工作由 LLM 通过 MCP 完成。先查看 resource_versions；除非用户明确指定其他版本，优先选择最新支持版本 ${LATEST_VERSION}，project_create 省略 version 时自动使用此版本。用户明确指定的旧版必须保留。资源自动从已注册官方包的 vanilla 版本层共享取用，不需要为每个项目版本导入独立资源包；resourceVersion 是实际源包版本，与项目目标版本不同。resource_search 和 resource_block 提供 projectId 后自动使用项目版本及兼容的已启用 Addons，建造只使用此目录中的 ID。使用 project_context 读取用户标记、资产、Addons 和参考图，优先复用 asset_library。预览 http://127.0.0.1:${port} 仅供人类检查与标记。警告：使用实体前必须通过对话获得用户明确授权，不得自行假定获批；没有按钮或令牌门禁。dry_run 是明确的逻辑子集，不能证明完整 Minecraft 行为正确。导出前运行 project_validate。`});
  for(const tool of catalog)mcp.registerTool(tool.name,{
    title:tool.name,description:tool.description,inputSchema:tool.schema.shape,
    annotations:{readOnlyHint:tool.readOnly,destructiveHint:tool.name==='project_delete'||tool.name==='region_clear',idempotentHint:tool.readOnly,openWorldHint:false}
  },async(args:any)=>{
    try{
      const response=await call(tool.name,args);
      if(tool.name==='reference_image'&&args.action==='read'){return {content:[{type:'text' as const,text:JSON.stringify(response.result.reference)},{type:'image' as const,data:response.result.base64,mimeType:response.result.mime}]};}
      // Repeating a large project in every edit response can exhaust the client's context.
      // Full snapshots are reserved for explicit project_open calls.
      const result=tool.name==='project_create'?{projectId:response.project.id,name:response.project.name,version:response.project.version,versionInfo:response.versionInfo,previewUrl:`http://127.0.0.1:${port}/?project=${response.project.id}`}:
        response.project&&tool.name!=='project_open'?{result:response.result,projectId:response.project.id,version:response.project.version,blockCount:response.project.blocks.length,entityCount:response.project.entities.length,updatedAt:response.project.updatedAt}:response.result;
      const entityRelevant=tool.name.startsWith('entity_')||args.includeEntities===true||tool.name==='command_set';
      const data={result,...(entityRelevant?{entityWarning:'使用实体前必须在对话中获得用户明确授权；LLM 不得自行假定已授权。'}:{})};return {content:[{type:'text' as const,text:JSON.stringify(data)}],structuredContent:data};
    }catch(e){return {isError:true,content:[{type:'text' as const,text:(e as Error).message}]};}
  });
  mcp.registerResource('building-guide','dynamicx://guide',{mimeType:'text/markdown',description:'建造、标记、资产复用、实体 prompt 授权和模拟边界'},async uri=>({contents:[{uri:uri.href,text:`# DynamicX 建造流程\n1. resource_versions 查看推荐版本和资源；除非用户明确要求其他版本，project_create 省略 version 使用最新支持版本 ${LATEST_VERSION}。用户要求旧版时显式指定；系统从已有官方分层资源按项目版本取用，不需要再导入一份旧版资源。\n2. project_context 读取用户标记、资产、参考图和 Addons。resource_search {projectId} 自动筛选项目版本方块及兼容的启用 Addons；resource_block 的 available=null 表示尚无法确认。\n3. 通过 asset_library 复用已有模块，再使用 block_batch / region_stack / shape_* / terrain_* 建造。\n4. block_states 调整朝向，nbt_* 编写有类型的数据。\n5. 用户在 http://127.0.0.1:${port} 预览并标记；annotation 读取反馈。\n6. project_validate 和 dry_run 检查；dry-run 不支持的行为必须在目标游戏验收。\n7. export_structure 或 export_world。\n\n警告：实体必须先通过对话取得用户明确授权。没有额外的 UI 按钮、令牌或有效期门禁。不要自行假定用户已授权。单项目最多 100 万方块，单区域操作最多 400 万体积。项目自动保存，支持 20 步撤销。\nNBT 类型格式：{type:"string",value:"文本"}；compound 的 value 是对象，list 的 value 是同类型 Tag 数组。\n项目目标版本与资源来源版本独立；同一官方资源目录可覆盖多个目标版本，仅读取符合目标版本的 vanilla 层。新放置、结构导入、资产复用与导出在保存前检查方块 ID；未知 ID、未启用或最低版本不兼容的 Addon 不能使用。仅在没有可覆盖目标版本的资源时导入一套可共享官方资源；缺少特殊模型材质不等于方块不可用。`}]}));
  await mcp.connect(new StdioServerTransport());return mcp;
}
