const fs=require('node:fs');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const assert=require('node:assert/strict');
function existing(name){try{return require(name);}catch{const root=execFileSync('npm',['root','-g'],{encoding:'utf8'}).trim();return require(path.join(root,name));}}
(async()=>{
 const base=process.env.DYNAMICX_URL||'http://127.0.0.1:4173';
 const session=await(await fetch(base+'/api/session')).json();
 const call=async(name,args)=>{const response=await fetch(base+'/api/tools/'+name,{method:'POST',headers:{'Content-Type':'application/json','X-DynamicX-UI':session.token},body:JSON.stringify(args)});const result=await response.json();if(!response.ok)throw new Error(result.error);return result;};
 const ownedAssets=[];let projectId,second,inspectorProject,ref,browser;
 try{
 const serviceStatus=await(await fetch(base+'/api/status')).json();
 assert.equal(serviceStatus.versionPolicy,'latest-unless-explicit');
 assert(serviceStatus.recommendedVersion);
 const recommendedVersion=serviceStatus.recommendedVersion;
 const projects=await(await fetch(base+'/api/projects')).json();const source=projects.find(p=>p.version===recommendedVersion&&p.blockCount>1000&&p.blockCount<100000);
 projectId=(await call('project_create',{name:'建筑预览验收'})).project.id;
 if(source){const p=await(await fetch(base+'/api/projects/'+source.id)).json();await call('block_batch',{projectId,blocks:p.blocks});}
 else{await call('shape_box',{projectId,from:[0,0,0],to:[20,10,14],hollow:true,block:{name:'minecraft:stone_bricks'}});await call('block_fill',{projectId,from:[3,3,0],to:[17,7,0],block:{name:'minecraft:glass'}});}
 ownedAssets.push((await call('asset_library',{action:'save',scope:'project',projectId,name:'石木模块',description:'项目中可复用的建筑局部',from:source?[-3,1,-9]:[0,0,0],to:source?[3,10,-8]:[3,8,0],tags:['立面']})).result.asset);
 ownedAssets.push((await call('asset_library',{action:'save',scope:'global',projectId,name:'公共立面模块',description:'通过 MCP 在其他项目复用',from:source?[-3,1,-9]:[0,0,0],to:source?[3,10,-8]:[3,8,0],tags:['公共构件']})).result.asset);
 ref=(await call('reference_image',{action:'add',projectId,name:'官方石材纹理参考',path:path.resolve('MinecraftBE-Resources/resource_packs/vanilla/textures/blocks/stone.png')})).result.reference;
 second=(await call('project_create',{name:'并行项目 · 预览验收',version:'1.20.12.01'})).project.id;
 const oldResources=serviceStatus.versions.find(v=>v.version==='1.20.12.01');
 assert.equal(oldResources?.available,true,'Older projects should adapt the existing official resource layers');
 assert(['shared','exact'].includes(oldResources.resourceMode));
 assert(oldResources.resourceVersion);
 await call('block_batch',{projectId:second,blocks:[{pos:[0,0,0],name:'minecraft:stone',states:{}},{pos:[1,0,0],name:'minecraft:cherry_planks',states:{}}]});
 for(const name of ['minecraft:stone','minecraft:cherry_planks']){
  const definition=(await call('resource_block',{projectId:second,name})).result;
  assert.equal(definition.available,true,name+' must be available for the older project');
  assert.equal(Object.keys(definition.faces).length,6,name+' needs real official surface textures');
  assert.equal(definition.resourceVersion,oldResources.resourceVersion);
  assert(Object.values(definition.faces).every(url=>url.startsWith('/api/textures/'+oldResources.resourceVersion+'/vanilla')));
 }
 const unavailable=(await call('resource_block',{projectId:second,name:'minecraft:copper_bulb'})).result;
 assert.equal(unavailable.available,false,'Newer blocks must not become available through shared resources');
 await assert.rejects(()=>call('block_set',{projectId:second,pos:[2,0,0],block:{name:'minecraft:copper_bulb'}}),/copper_bulb|1\.20|版本|不可用/);
 const olderPreview=await(await fetch(base+'/api/preview/'+second)).json();
 assert.equal(olderPreview.project.version,'1.20.12.01');assert.equal(olderPreview.project.blocks.length,2);assert.deepEqual(olderPreview.missing,[]);
 const tag=(type,value)=>({type,value});
 inspectorProject=(await call('project_create',{name:'DynamicX 检查器验收'})).project.id;
 await call('block_batch',{projectId:inspectorProject,blocks:[
  {pos:[0,0,0],name:'minecraft:stone',states:{}},
  {pos:[2,0,0],name:'minecraft:standing_sign',states:{},nbt:{id:tag('string','Sign'),x:tag('int',2),y:tag('int',0),z:tag('int',0),CustomName:tag('string','  '),FrontText:tag('compound',{Text:tag('string','\n\n')}),BackText:tag('compound',{}),EmptyItems:tag('list',[])}},
  {pos:[4,0,0],name:'minecraft:command_block',states:{conditional_bit:false,facing_direction:0},nbt:{id:tag('string','CommandBlock'),SuccessCount:tag('int',0),auto:tag('byte',0),CustomName:tag('string','')}},
  {pos:[6,0,0],name:'minecraft:standing_sign',states:{ground_sign_direction:0}}
 ]});
 await call('nbt_sign',{projectId:inspectorProject,pos:[6,0,0],text:['DynamicX','验收入口','','']});
 for(const [x,text] of [[0,'检查器：空字段'],[2,'检查器：空容器'],[4,'检查器：零与关闭'],[6,'检查器：告示牌']])await call('annotation',{projectId:inspectorProject,action:'add',kind:'block',from:[x,0,0],text});
 const amv=existing('amv-playwright');browser=await amv.launch(null,{headless:true,singleProcess:true});
 const dir=path.resolve('.dynamicx/qa');fs.mkdirSync(dir,{recursive:true});
 const errors=[],requests=[];let markerId;
 const awaitVersion=async(page,version)=>page.waitForFunction(v=>document.querySelector('[data-testid="project-version"]')?.getAttribute('data-version')===v,version);
 const chooseOption=async(page,label,value)=>{await page.getByRole('combobox',{name:label,exact:true}).click();await page.getByRole('option',{name:value,exact:true}).click();};
 const settle=async(page)=>page.waitForTimeout(260);
  const context=await browser.newContext({viewport:{width:1440,height:1000},deviceScaleFactor:1});const page=await context.newPage();
  page.on('pageerror',e=>errors.push(e.message));page.on('response',r=>{if(r.url().includes('/api/textures/'))requests.push({url:r.url(),status:r.status()});});
  await page.goto(base+'/?project='+projectId,{waitUntil:'networkidle',timeout:60000});
  await page.waitForFunction(()=>!document.querySelector('.loading-pill'),{timeout:60000});await page.waitForTimeout(700);
  assert.equal(await page.locator('.left-panel,.material-list,.tools-pane,.entity-permission,.code-editor').count(),0);
  assert(!(await page.locator('body').innerText()).includes('落成方块'));
  assert.equal(await page.locator('.review-sidebar').count(),1);
  assert.equal(await page.locator('select').count(),0);
  assert((await page.title()).startsWith('DynamicX'));assert.equal(await page.locator('link[rel="icon"]').getAttribute('href'),'/favicon.svg');assert(await page.locator('.brand-icon img').evaluate(image=>image.complete&&image.naturalWidth>0));assert.equal(await page.locator('.brand-icon img').getAttribute('src'),'/dynamicx.svg');
  await awaitVersion(page,recommendedVersion);
  const versionBox=page.getByRole('status',{name:'Bedrock 项目版本',exact:true});assert(await versionBox.isVisible());
  assert((await versionBox.innerText()).includes('最新推荐'));
  assert((await versionBox.innerText()).includes(recommendedVersion));
  assert.equal(await versionBox.locator('button,input,select').count(),0);
  const projectSelector=page.getByRole('combobox',{name:'当前项目',exact:true});
  await projectSelector.focus();await page.keyboard.press('Home');
  assert.equal(await projectSelector.getAttribute('aria-expanded'),'true');
  let activeOption=await projectSelector.getAttribute('aria-activedescendant');assert.equal(await page.locator('[id="'+activeOption+'"]').getAttribute('data-index'),'0');
  await page.keyboard.press('End');activeOption=await projectSelector.getAttribute('aria-activedescendant');assert.equal(Number(await page.locator('[id="'+activeOption+'"]').getAttribute('data-index')),(await page.getByRole('option').count())-1);
  await page.keyboard.press('ArrowUp');await page.keyboard.press('ArrowDown');await page.keyboard.press('Escape');
  assert.equal(await projectSelector.getAttribute('aria-expanded'),'false');assert(await projectSelector.evaluate(el=>document.activeElement===el));
  await projectSelector.click();await page.locator('.review-sidebar h1').click();assert.equal(await projectSelector.getAttribute('aria-expanded'),'false');
  await projectSelector.focus();await page.keyboard.press('ArrowDown');await page.keyboard.press('Tab');assert.equal(await projectSelector.getAttribute('aria-expanded'),'false');
  assert.equal(await page.locator('#layer').evaluate(el=>getComputedStyle(el).appearance),'none');
  assert.notEqual(await page.locator('.sidebar-shell').evaluate(el=>getComputedStyle(el).transitionDuration),'0s');
  await page.screenshot({path:path.join(dir,'desktop.png'),fullPage:true});
  const canvas=page.locator('.model-view canvas').last();await canvas.waitFor();const dimensions=await canvas.boundingBox();assert(dimensions&&dimensions.width>100&&dimensions.height>100);
  await page.getByRole('button',{name:'单个方块',exact:true}).click();await canvas.click({position:{x:dimensions.width*.5,y:dimensions.height*.5}});
  await page.getByLabel('给 LLM 的修改意见',{exact:true}).fill('验收：此处保留朝向与材质');await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api/tools/annotation')&&r.request().method()==='POST'&&r.status()===200),page.getByRole('button',{name:'保存标记',exact:true}).click()]);
  await page.locator('.marker-list').getByText('验收：此处保留朝向与材质',{exact:true}).first().waitFor();
  const markers=await(await fetch(base+'/api/annotations/'+projectId)).json();markerId=markers.markers.find(m=>m.text==='验收：此处保留朝向与材质').id;assert(markerId);
  assert(await page.locator('.coordinate-readout').isVisible());
  await page.getByRole('button',{name:'区域选区',exact:true}).click();await page.getByLabel('起点坐标 x, y, z',{exact:true}).fill('-3, 1, -9');await page.getByLabel('终点坐标 x, y, z',{exact:true}).fill('3, 10, -8');await page.getByLabel('给 LLM 的修改意见',{exact:true}).fill('验收：提高这面窗户');await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api/tools/annotation')&&r.request().method()==='POST'&&r.status()===200),page.getByRole('button',{name:'保存标记',exact:true}).click()]);await page.locator('.marker-list').getByText('验收：提高这面窗户',{exact:true}).first().waitFor();
  await page.getByRole('button',{name:/^项目资产库/}).click();await settle(page);assert(await page.getByText('石木模块',{exact:true}).first().isVisible());
  await page.getByRole('button',{name:/^全局资产库/}).click();await settle(page);assert(await page.getByText('公共立面模块',{exact:true}).first().isVisible());
  await chooseOption(page,'选择参考图','官方石材纹理参考');await page.locator('.reference-pane').waitFor();assert(await page.locator('.reference-pane img').evaluate(img=>img.complete&&img.naturalWidth>0));
  await page.getByRole('button',{name:'叠加对照',exact:true}).click();await page.locator('.reference-overlay').waitFor();await settle(page);assert.equal(await page.locator('.reference-pane').count(),0);await page.getByRole('button',{name:'隐藏',exact:true}).click();await settle(page);assert.equal(await page.locator('.reference-overlay').count(),0);
  await page.getByRole('button',{name:'退出',exact:true}).click();
  await projectSelector.click();const secondIndex=await page.getByRole('option').allTextContents().then(labels=>labels.findIndex(label=>label.includes('并行项目 · 预览验收')));assert(secondIndex>=0);await page.keyboard.press('Home');for(let index=0;index<secondIndex;index++)await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');
  await page.waitForFunction(id=>new URL(location.href).searchParams.get('project')===id,second);await awaitVersion(page,'1.20.12.01');
  assert((await versionBox.innerText()).includes('保留项目指定版本'));assert.equal(await versionBox.locator('.version-recommended').count(),0);
  assert.equal(await versionBox.getAttribute('data-resources'),'ready');
  assert.equal(await versionBox.getAttribute('data-resource-mode'),oldResources.resourceMode);
  assert.equal(await versionBox.getAttribute('data-resource-version'),oldResources.resourceVersion);
  if(oldResources.resourceMode==='shared'){assert((await versionBox.innerText()).includes('共享官方资源 '+oldResources.resourceVersion));assert((await versionBox.innerText()).includes('按项目版本适配'));}
  else assert((await versionBox.innerText()).includes('官方资源 '+oldResources.resourceVersion));
  await page.waitForFunction(()=>!document.querySelector('.loading-pill')&&Array.from(document.querySelectorAll('.preview-status>span')).some(element=>/2 个表面方块/.test(element.textContent||'')),{timeout:60000});
  assert.equal(await page.locator('.texture-warning').count(),0);
  assert(requests.some(request=>request.url.includes('/api/textures/'+oldResources.resourceVersion+'/vanilla/')&&request.status===200),'Older project must load official texture bytes from the resolved source layer');
  await page.screenshot({path:path.join(dir,'desktop-shared-resources.png'),fullPage:true});
  await projectSelector.click();await page.locator('.select-option[data-value="'+inspectorProject+'"]').click();
  await page.waitForFunction(id=>new URL(location.href).searchParams.get('project')===id,inspectorProject);
  const inspectMarker=async(text,x)=>{await page.locator('.marker-list .marker-content').filter({hasText:text}).click();await page.waitForFunction(expected=>document.querySelector('.coordinate-readout>span')?.textContent==='X'+expected,x);};
  await inspectMarker('检查器：空字段',0);assert.equal(await page.locator('[data-testid="block-states"]').count(),0);assert.equal(await page.locator('[data-testid="block-nbt"]').count(),0);assert(await page.locator('.coordinate-readout').isVisible());
  await inspectMarker('检查器：空容器',2);assert.equal(await page.locator('[data-testid="block-states"]').count(),0);assert.equal(await page.locator('[data-testid="block-nbt"]').count(),0);assert(!(await page.locator('body').innerText()).includes('此方块没有附加 NBT'));
  await inspectMarker('检查器：零与关闭',4);assert(await page.locator('[data-testid="block-states"]').isVisible());assert(await page.locator('[data-testid="block-nbt"]').isVisible());
  const zeroStates=JSON.parse(await page.locator('[data-testid="block-states"] pre').innerText()),zeroNbt=JSON.parse(await page.locator('[data-testid="block-nbt"] pre').innerText());assert.equal(zeroStates.conditional_bit,false);assert.equal(zeroStates.facing_direction,0);assert.equal(zeroNbt.SuccessCount.value,0);assert.equal(zeroNbt.auto.value,0);assert.equal(zeroNbt.CustomName.value,'');
  await inspectMarker('检查器：告示牌',6);assert(await page.locator('[data-testid="block-nbt"]').isVisible());assert((await page.locator('[data-testid="block-nbt"] pre').innerText()).includes('验收入口'));
  const unchanged=await(await fetch(base+'/api/projects/'+inspectorProject)).json();assert.equal(unchanged.blocks.find(block=>block.pos[0]===2).nbt.CustomName.value,'  ');assert.equal(unchanged.blocks.find(block=>block.pos[0]===4).nbt.SuccessCount.value,0);
  await projectSelector.click();await page.locator('.select-option[data-value="'+projectId+'"]').click();
  await page.waitForFunction(id=>new URL(location.href).searchParams.get('project')===id,projectId);await awaitVersion(page,recommendedVersion);await page.waitForTimeout(500);
  await page.screenshot({path:path.join(dir,'desktop-review.png'),fullPage:true});
  await page.getByRole('button',{name:'收起侧栏',exact:true}).click();assert.equal(await page.locator('.review-sidebar').getAttribute('aria-hidden'),'true');assert(await page.locator('.review-sidebar').evaluate(el=>el.inert));await settle(page);assert(!(await page.locator('.review-sidebar').isVisible()));assert(await versionBox.isVisible());await page.screenshot({path:path.join(dir,'desktop-clean.png'),fullPage:true});
  await page.setViewportSize({width:390,height:844});await page.getByRole('button',{name:'适应建筑大小',exact:true}).click();await page.waitForTimeout(400);await page.screenshot({path:path.join(dir,'mobile.png'),fullPage:true});
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1));
  await page.getByRole('button',{name:'展开侧栏',exact:true}).click();await settle(page);assert(await page.getByRole('combobox',{name:'当前项目',exact:true}).isVisible());await page.screenshot({path:path.join(dir,'mobile-sidebar.png'),fullPage:true});
  await page.getByRole('combobox',{name:'当前项目',exact:true}).click();const popup=await page.getByRole('listbox').boundingBox();assert(popup&&popup.x>=0&&popup.x+popup.width<=390);await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'关闭项目侧栏',exact:true}).click();await settle(page);assert(await page.getByRole('button',{name:'展开侧栏',exact:true}).evaluate(el=>el===document.activeElement));
  await page.setViewportSize({width:320,height:740});await settle(page);assert(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1));const smallVersion=await versionBox.boundingBox();assert(smallVersion&&smallVersion.x>=0&&smallVersion.x+smallVersion.width<=320);assert(await versionBox.isVisible());
  await page.emulateMedia({reducedMotion:'reduce'});await page.getByRole('button',{name:'展开侧栏',exact:true}).click();
  assert.equal(await page.locator('.sidebar-shell').evaluate(el=>getComputedStyle(el).transitionDuration),'0s');assert.equal(await page.locator('.section-expander').first().evaluate(el=>getComputedStyle(el).transitionDuration),'0s');
  await page.getByRole('combobox',{name:'当前项目',exact:true}).click();assert.equal(await page.getByRole('listbox').evaluate(el=>getComputedStyle(el).animationName),'none');assert.equal(await page.getByRole('listbox').evaluate(el=>getComputedStyle(el).transitionDuration),'0s');await page.keyboard.press('Escape');await page.getByRole('button',{name:'关闭项目侧栏',exact:true}).click();
  assert(requests.length>0);assert(requests.every(r=>r.status===200));assert.deepEqual(errors,[]);
  fs.writeFileSync(path.join(dir,'browser-report.json'),JSON.stringify({passed:true,projectId,recommendedVersion,keyboardChecks:true,reducedMotionChecks:true,inspectorChecks:true,brandChecks:true,errors,textureRequests:requests.length,oldProjectResourceMode:oldResources.resourceMode,oldProjectResourceVersion:oldResources.resourceVersion,versionBlockChecks:true,screenshots:['desktop.png','desktop-shared-resources.png','desktop-review.png','desktop-clean.png','mobile.png','mobile-sidebar.png'],renderer:await page.locator('.fallback-caption').textContent().catch(()=> 'webgl')},null,2));
  console.log(JSON.stringify({passed:true,projectId,recommendedVersion,keyboardChecks:true,reducedMotionChecks:true,inspectorChecks:true,brandChecks:true,errors,textureRequests:requests.length,screenshots:dir},null,2));
 }finally{
  const cleanupErrors=[];
  const clean=async(label,action)=>{try{await action();}catch(error){cleanupErrors.push(label+': '+error.message);}};
  if(browser)await clean('browser',()=>browser.close());
  for(const asset of ownedAssets)await clean('asset '+asset.id,()=>call('asset_library',{action:'remove',projectId,id:asset.id,scope:asset.scope}));
  if(projectId&&ref)await clean('reference '+ref.id,()=>call('reference_image',{action:'remove',projectId,id:ref.id}));
  if(inspectorProject)await clean('project '+inspectorProject,()=>call('project_delete',{projectId:inspectorProject,confirm:true}));
  if(second)await clean('project '+second,()=>call('project_delete',{projectId:second,confirm:true}));
  if(projectId)await clean('project '+projectId,()=>call('project_delete',{projectId,confirm:true}));
  if(cleanupErrors.length){console.error('Browser smoke cleanup failed:\n'+cleanupErrors.join('\n'));process.exitCode=1;}
 }
})().catch(e=>{console.error(e);process.exitCode=1;});
