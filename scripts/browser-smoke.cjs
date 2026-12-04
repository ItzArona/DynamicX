const fs=require('node:fs');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const assert=require('node:assert/strict');
function existing(name){try{return require(name);}catch{const root=execFileSync('npm',['root','-g'],{encoding:'utf8'}).trim();return require(path.join(root,name));}}
(async()=>{
 const base=process.env.MCBUILD_URL||'http://127.0.0.1:4173';
 const session=await(await fetch(base+'/api/session')).json();
 const call=async(name,args)=>{const response=await fetch(base+'/api/tools/'+name,{method:'POST',headers:{'Content-Type':'application/json','X-MCBuild-UI':session.token},body:JSON.stringify(args)});const result=await response.json();if(!response.ok)throw new Error(result.error);return result;};
 const projects=await(await fetch(base+'/api/projects')).json();const source=projects.find(p=>p.blockCount>1000&&p.blockCount<100000);
 const projectId=(await call('project_create',{name:'建筑预览验收',version:'1.26.0.2'})).project.id;
 if(source){const p=await(await fetch(base+'/api/projects/'+source.id)).json();await call('block_batch',{projectId,blocks:p.blocks});}
 else{await call('shape_box',{projectId,from:[0,0,0],to:[20,10,14],hollow:true,block:{name:'minecraft:stone_bricks'}});await call('block_fill',{projectId,from:[3,3,0],to:[17,7,0],block:{name:'minecraft:glass'}});}
 const ownedAssets=[];
 ownedAssets.push((await call('asset_library',{action:'save',scope:'project',projectId,name:'石木模块',description:'项目中可复用的建筑局部',from:source?[-3,1,-9]:[0,0,0],to:source?[3,10,-8]:[3,8,0],tags:['立面']})).result.asset);
 ownedAssets.push((await call('asset_library',{action:'save',scope:'global',projectId,name:'公共立面模块',description:'通过 MCP 在其他项目复用',from:source?[-3,1,-9]:[0,0,0],to:source?[3,10,-8]:[3,8,0],tags:['公共构件']})).result.asset);
 const ref=(await call('reference_image',{action:'add',projectId,name:'官方石材纹理参考',path:path.resolve('MinecraftBE-Resources/resource_packs/vanilla/textures/blocks/stone.png')})).result.reference;
 const second=(await call('project_create',{name:'并行项目 · 预览验收',version:'1.26.0.2'})).project.id;
 await call('block_set',{projectId:second,pos:[0,0,0],block:{name:'minecraft:stone'}});
 const amv=existing('amv-playwright'),browser=await amv.launch(null,{headless:true,singleProcess:true});
 const dir=path.resolve('.mcbuild/qa');fs.mkdirSync(dir,{recursive:true});
 const errors=[],requests=[];let markerId;
 try{
  const context=await browser.newContext({viewport:{width:1440,height:1000},deviceScaleFactor:1});const page=await context.newPage();
  page.on('pageerror',e=>errors.push(e.message));page.on('response',r=>{if(r.url().includes('/api/textures/'))requests.push({url:r.url(),status:r.status()});});
  await page.goto(base+'/?project='+projectId,{waitUntil:'networkidle',timeout:60000});
  await page.waitForFunction(()=>!document.querySelector('.loading-pill'),{timeout:60000});await page.waitForTimeout(700);
  assert.equal(await page.locator('.left-panel,.material-list,.tools-pane,.entity-permission,.code-editor').count(),0);
  assert(!(await page.locator('body').innerText()).includes('落成方块'));
  assert.equal(await page.locator('.review-sidebar').count(),1);
  await page.screenshot({path:path.join(dir,'desktop.png'),fullPage:true});
  const canvas=page.locator('.model-view canvas').last();await canvas.waitFor();const dimensions=await canvas.boundingBox();assert(dimensions&&dimensions.width>100&&dimensions.height>100);
  await page.getByRole('button',{name:'单个方块',exact:true}).click();await canvas.click({position:{x:dimensions.width*.5,y:dimensions.height*.5}});
  await page.getByLabel('给 LLM 的修改意见',{exact:true}).fill('验收：此处保留朝向与材质');await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api/tools/annotation')&&r.request().method()==='POST'&&r.status()===200),page.getByRole('button',{name:'保存标记',exact:true}).click()]);
  await page.locator('.marker-list').getByText('验收：此处保留朝向与材质',{exact:true}).first().waitFor();
  const markers=await(await fetch(base+'/api/annotations/'+projectId)).json();markerId=markers.markers.find(m=>m.text==='验收：此处保留朝向与材质').id;assert(markerId);
  assert(await page.getByText('NBT 数据 · 只读',{exact:true}).isVisible());
  await page.getByRole('button',{name:'区域选区',exact:true}).click();await page.getByLabel('起点坐标 x, y, z',{exact:true}).fill('-3, 1, -9');await page.getByLabel('终点坐标 x, y, z',{exact:true}).fill('3, 10, -8');await page.getByLabel('给 LLM 的修改意见',{exact:true}).fill('验收：提高这面窗户');await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api/tools/annotation')&&r.request().method()==='POST'&&r.status()===200),page.getByRole('button',{name:'保存标记',exact:true}).click()]);await page.locator('.marker-list').getByText('验收：提高这面窗户',{exact:true}).first().waitFor();
  await page.locator('.sidebar-section>summary').filter({hasText:'项目资产库'}).click();assert(await page.getByText('石木模块',{exact:true}).first().isVisible());
  await page.locator('.sidebar-section>summary').filter({hasText:'全局资产库'}).click();assert(await page.getByText('公共立面模块',{exact:true}).first().isVisible());
  await page.locator('.reference-select select').selectOption({label:'官方石材纹理参考'});await page.locator('.reference-pane').waitFor();assert(await page.locator('.reference-pane img').evaluate(img=>img.complete&&img.naturalWidth>0));
  await page.getByRole('button',{name:'叠加对照',exact:true}).click();await page.locator('.reference-overlay').waitFor();await page.getByRole('button',{name:'隐藏',exact:true}).click();
  await page.getByRole('button',{name:'退出',exact:true}).click();
  await page.getByLabel('当前项目',{exact:true}).selectOption(second);await page.waitForFunction(id=>new URL(location.href).searchParams.get('project')===id,second);await page.getByLabel('当前项目',{exact:true}).selectOption(projectId);await page.waitForFunction(id=>new URL(location.href).searchParams.get('project')===id,projectId);await page.waitForTimeout(500);
  await page.screenshot({path:path.join(dir,'desktop-review.png'),fullPage:true});
  await page.getByRole('button',{name:'收起侧栏',exact:true}).click();assert.equal(await page.locator('.review-sidebar').count(),0);await page.screenshot({path:path.join(dir,'desktop-clean.png'),fullPage:true});
  await page.setViewportSize({width:390,height:844});await page.getByRole('button',{name:'适应建筑大小',exact:true}).click();await page.waitForTimeout(400);await page.screenshot({path:path.join(dir,'mobile.png'),fullPage:true});
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1));
  await page.getByRole('button',{name:'展开侧栏',exact:true}).click();assert(await page.getByLabel('当前项目',{exact:true}).isVisible());await page.screenshot({path:path.join(dir,'mobile-sidebar.png'),fullPage:true});
  assert(requests.length>0);assert(requests.every(r=>r.status===200));assert.deepEqual(errors,[]);
  fs.writeFileSync(path.join(dir,'browser-report.json'),JSON.stringify({passed:true,projectId,errors,textureRequests:requests.length,screenshots:['desktop.png','desktop-review.png','desktop-clean.png','mobile.png','mobile-sidebar.png'],renderer:await page.locator('.fallback-caption').textContent().catch(()=> 'webgl')},null,2));
  console.log(JSON.stringify({passed:true,projectId,errors,textureRequests:requests.length,screenshots:dir},null,2));
 }finally{await browser.close();for(const asset of ownedAssets)await call('asset_library',{action:'remove',projectId,id:asset.id,scope:asset.scope});await call('reference_image',{action:'remove',projectId,id:ref.id});await call('project_delete',{projectId:second,confirm:true});await call('project_delete',{projectId,confirm:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
