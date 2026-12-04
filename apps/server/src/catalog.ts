import { z } from 'zod';
import { LATEST_VERSION, VERSIONS } from './types.js';
export const pos=z.tuple([z.number().int().min(-30000000).max(30000000),z.number().int().min(-2048).max(2047),z.number().int().min(-30000000).max(30000000)]);
const realPos=z.tuple([z.number().finite(),z.number().finite(),z.number().finite()]);
const states=z.record(z.union([z.string().max(256),z.number().int(),z.boolean()]));
const nbt=z.record(z.object({type:z.enum(['byte','short','int','long','float','double','string','list','compound','byteArray','intArray','longArray']),value:z.unknown()}).strict());
const identifier=z.string().regex(/^[a-z0-9_.-]+:[a-z0-9_./-]+$/).max(256);
const block=z.object({name:identifier,states:states.optional(),nbt:nbt.optional()}).strict();
const entity=z.object({id:z.string().min(1).max(128),identifier,pos:realPos,nbt:nbt.optional()}).strict();
const project={projectId:z.string().uuid()};
const region={from:pos,to:pos};
const version=z.enum(VERSIONS);
export interface ToolInfo {name:string;description:string;schema:z.ZodObject<any>;readOnly:boolean;group:string}
const tool=(name:string,group:string,description:string,shape:z.ZodRawShape={},readOnly=false):ToolInfo=>({name,group,description,schema:z.object(shape).strict(),readOnly});
const p=(name:string,group:string,description:string,shape:z.ZodRawShape={},readOnly=false)=>tool(name,group,description,{...project,...shape},readOnly);
const entityWarning='警告：使用实体前必须通过对话获得用户明确授权。LLM 不得自行假定用户已授权；本工具不设技术门禁。';
export const catalog:ToolInfo[]=[
  tool('project_create','项目',`创建 Bedrock 建筑项目。除非用户明确指定其他版本，LLM 应优先选择最新支持版本 ${LATEST_VERSION}；省略 version 自动使用最新版。坐标采用 x/y/z；范围两端均包含。`,{name:z.string().trim().min(1).max(100),version:version.default(LATEST_VERSION).describe('目标 Minecraft 版本；仅当用户明确指定其他版本时选择旧版。')}),
  tool('project_list','项目','列出本机已保存项目。',{},true),
  p('project_open','项目','读取完整项目。大型建筑优先使用 project_stats 和区域查询。',{},true),
  p('project_save','项目','保存项目，可修改名称。每次编辑也会自动原子保存。',{name:z.string().trim().min(1).max(100).optional()}),
  p('project_delete','项目','删除项目及历史；必须传 confirm=true。',{confirm:z.literal(true)}),
  p('project_validate','项目','检查边界、重复坐标、方块/NBT 数据、目标版本方块目录与 Addon 兼容性；缺资源的 ID 标记为无法确认。',{},true),
  p('project_stats','项目','统计方块、实体、材料用量和边界。',{},true),
  p('project_undo','项目','撤销最近一次编辑。若涉及实体，先在对话中获得用户授权。'),
  p('project_redo','项目','重做最近撤销的编辑。若涉及实体，先在对话中获得用户授权。'),
  p('project_checkpoint','项目','保存带名称的检查点，返回本地备份路径。',{label:z.string().trim().min(1).max(80)}),
  tool('resource_versions','资源',`查看目标版本、自动解析的 resourceVersion / resourceMode 和 recommended 推荐标志。同一官方分层资源可覆盖多个项目版本，无需重复导入。除非用户明确指定其他版本，优先选择最新支持版本 ${LATEST_VERSION}。`,{},true),
  tool('resource_import','资源','注册一套本地官方 APK/ZIP 或 resource_packs 分层资源；version 指实际来源版本，多个项目版本会自动共享并选择对应 vanilla 层，不必逐版本导入。不会下载或分发官方资源。',{version,path:z.string().min(1).max(4096)}),
  tool('resource_search','资源','按项目版本筛选共享官方资源中的可用方块与纹理。有 projectId 时自动采用项目版本并包含兼容的已启用 Addons；无项目时 version 默认为最新版。',{version:version.default(LATEST_VERSION),projectId:project.projectId.optional(),q:z.string().max(128).default(''),offset:z.number().int().min(0).default(0),limit:z.number().int().min(1).max(200).default(100)},true),
  tool('resource_block','资源','获取目标版本方块的 available 状态、各面材质与预览限制。projectId 自动采用项目版本并解析兼容的已启用 Addons；available=null 表示尚无覆盖目标版本的官方资源；resourceVersion 记录真实来源版本。',{version:version.default(LATEST_VERSION),projectId:project.projectId.optional(),name:identifier,states:states.default({})},true),
  p('project_preview','预览','返回浏览器预览链接、边界与缺失官方材质列表。',{},true),
  p('block_get','方块','读取一个坐标的方块与 NBT。',{pos},true),
  p('block_set','方块','放置方块，支持完整 Bedrock states 和 typed NBT。',{pos,block}),
  p('block_batch','方块','原子批量放置方块；单次上限 100000。',{blocks:z.array(block.extend({pos})).max(100000)}),
  p('block_remove','方块','移除一个方块。',{pos}),
  p('block_fill','方块','填充包含两端的长方体，可为空心；每次体积上限 4000000。',{...region,block,hollow:z.boolean().optional()}),
  p('block_replace','方块','替换选区内指定 ID 的方块。',{...region,match:identifier,block}),
  p('block_states','方块','更新朝向、轴向等 Bedrock 方块状态；保留其余状态。',{pos,states}),
  p('region_copy','区域','按 offset 复制选区，保留方块状态和 NBT。',{...region,offset:pos,includeAir:z.boolean().optional()}),
  p('region_move','区域','按 offset 移动选区。',{...region,offset:pos}),
  p('region_rotate','区域','绕选区最小角旋转 Y 轴，并同步常见朝向状态。',{...region,degrees:z.union([z.literal(90),z.literal(180),z.literal(270)])}),
  p('region_mirror','区域','镜像选区，调整朝向状态。',{...region,axis:z.enum(['x','y','z'])}),
  p('region_stack','区域','沿偏移重复选区，适用于楼层、桥梁与重复模块。',{...region,offset:pos,count:z.number().int().min(1).max(256)}),
  p('region_clear','区域','清空选区内的方块。',region),
  p('shape_box','几何','构造长方体或空心建筑外壳。',{...region,block,hollow:z.boolean().optional()}),
  p('shape_sphere','几何','构造球体或球壳。',{center:pos,radius:z.number().min(0).max(128),block,hollow:z.boolean().optional()}),
  p('shape_cylinder','几何','构造沿指定轴的柱体或管道。',{center:pos,radius:z.number().min(0).max(128),height:z.number().int().min(1).max(512),axis:z.enum(['x','y','z']).default('y'),block,hollow:z.boolean().optional()}),
  p('shape_line','几何','连接两点生成离散三维直线。',{...region,block}),
  p('shape_arch','几何','沿 x/y 构造拱门，沿 z 延伸深度。',{origin:pos,width:z.number().int().min(3).max(512),height:z.number().int().min(2).max(512),depth:z.number().int().min(1).max(256),block}),
  p('terrain_heightmap','地形','根据 heights[z][x] 高度矩阵从 origin 向上填充地形。',{origin:pos,heights:z.array(z.array(z.number().int().min(0).max(512)).max(512)).max(512),block,surface:block.optional()}),
  p('terrain_noise','地形','以确定性 seed 生成平滑噪声地形，支持不同表层材料。',{...region,seed:z.number().int().min(0).max(2147483647),scale:z.number().min(0.01).max(1024),amplitude:z.number().min(0).max(512),baseHeight:z.number().int().min(-2048).max(2047),block,surface:block.optional()}),
  p('nbt_get','NBT','读取有类型的方块实体 NBT（不是游戏实体）。',{pos},true),
  p('nbt_set','NBT','设置完整 typed NBT；byte/short/int/long 等保留精确类型。',{pos,nbt}),
  p('nbt_sign','NBT','写入告示牌正面/背面文字，适配目标版本；每行最多 1024 UTF-8 字节。',{pos,text:z.array(z.string().max(1024)).max(4),backText:z.array(z.string().max(1024)).max(4).optional()}),
  p('nbt_banner','NBT','设置旗帜底色与图案序列。',{pos,base:z.number().int().min(0).max(15),patterns:z.array(z.object({pattern:z.string().min(1).max(32),color:z.number().int().min(0).max(15)}).strict()).max(20)}),
  p('nbt_container','NBT','设置箱子等容器的物品，保留槽位与物品 NBT；槽位还受实际容器容量限制。',{pos,items:z.array(z.object({slot:z.number().int().min(0).max(53),name:identifier,count:z.number().int().min(1).max(64),damage:z.number().int().min(0).max(32767).optional(),tag:nbt.optional()}).strict()).max(54)}),
  p('entity_list','实体','读取项目实体列表。'+entityWarning,{},true),
  p('entity_add','实体','添加游戏实体。'+entityWarning,{entity}),
  p('entity_update','实体','编辑实体的位置、类型或 typed NBT。'+entityWarning,{id:z.string().min(1),identifier:identifier.optional(),pos:realPos.optional(),nbt:nbt.optional()}),
  p('entity_remove','实体','删除实体。'+entityWarning,{id:z.string().min(1)}),
  p('command_set','命令','设置命令方块模式、朝向、延迟与命令。涉及实体的命令同样需要用户授权。',{pos,command:z.string().min(1).max(32767),mode:z.enum(['impulse','repeat','chain']).default('impulse'),conditional:z.boolean().default(false),alwaysActive:z.boolean().default(false),tickDelay:z.number().int().min(0).max(1200).default(0),facing:z.number().int().min(0).max(5).default(5)}),
  p('dry_run','模拟','在隔离副本运行确定性逻辑子集：平面红石线、开关、电源、延迟中继器、灯与命令链。不是官方 Bedrock 运行时；不支持部分会明确报告。',{ticks:z.number().int().min(1).max(1200).default(40),inputs:z.array(z.object({pos,powered:z.boolean(),tick:z.number().int().min(0).max(1199).default(0)}).strict()).max(1024).default([])},true),
  p('dry_run_inspect','模拟','读取之前的 dry-run 轨迹和限制。',{runId:z.string().uuid()},true),
  p('export_structure','导出','导出真实 Bedrock 小端 NBT .mcstructure。默认导出空位为空气，includeAir=false 将空位作为结构空位。实体默认排除，包含实体必须授权。',{from:pos.optional(),to:pos.optional(),includeAir:z.boolean().default(true),includeEntities:z.boolean().default(false)}),
  p('export_world','导出','导出含 LevelDB、level.dat、结构备份的 .mcworld。支持 -64..319 高度；须在目标 MC 版本验收。',{includeEntities:z.boolean().default(false),spawn:pos.optional()}),
  p('import_structure','导入','解析并导入 base64 编码 .mcstructure；默认不导入实体。',{base64:z.string().min(1).max(90_000_000),origin:pos.optional(),includeEntities:z.boolean().default(false)}),
  p('annotation','标记','读取用户的单方块/选区标记，或添加、删除标记。标记只表达反馈，不改变建筑。',{action:z.enum(['list','add','remove','clear']).default('list'),id:z.string().uuid().optional(),kind:z.enum(['block','region']).optional(),from:pos.optional(),to:pos.optional(),text:z.string().max(2000).optional()}),
  tool('asset_library','资产','保存可重复使用的结构到项目或全局资产库；实例化时可旋转/镜像并偏移位置。复用实体前需通过对话获用户授权。',{action:z.enum(['list','save','instantiate','remove']),projectId:project.projectId.optional(),scope:z.enum(['project','global']).default('project'),id:z.string().uuid().optional(),name:z.string().min(1).max(100).optional(),description:z.string().max(2000).default(''),tags:z.array(z.string().max(40)).max(20).default([]),from:pos.optional(),to:pos.optional(),origin:pos.optional(),rotation:z.union([z.literal(0),z.literal(90),z.literal(180),z.literal(270)]).default(0),mirror:z.enum(['x','y','z']).optional(),includeEntities:z.boolean().default(false)}),
  p('addon_manage','Addons','注册本地 Addon 目录、.mcpack 或 .mcaddon，按项目启用或禁用。仅启用 min_engine_version 不高于项目版本的 Addon。可渲染自定义 cube 材质；复杂几何/脚本明确标记限制。',{action:z.enum(['list','import','enable','disable','remove']),id:z.string().uuid().optional(),path:z.string().min(1).max(4096).optional()}),
  p('reference_image','参考图','给项目附加本地 PNG/JPEG/WebP 参考图；read 将图像作为 MCP image 内容返回供 LLM 比较。支持列表和移除。',{action:z.enum(['list','add','read','remove']),id:z.string().uuid().optional(),path:z.string().min(1).max(4096).optional(),name:z.string().max(100).optional()}),
  p('project_context','协作','一次读取项目摘要、用户标记、项目资产、全局资产、启用的 Addons 与参考图链接，供 LLM 接续工作。',{},true)
];
if(catalog.length!==55)throw new Error(`Expected 55 tools, got ${catalog.length}`);
export const toolsByName = new Map(catalog.map(t=>[t.name,t]));
