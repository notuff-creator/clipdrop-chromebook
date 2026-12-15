'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {once}=require('node:events');

const TOKEN='viceclips-highlight-test-token-0123456789abcdef';
const WORKER_TOKEN='viceclips-highlight-worker-token-0123456789abcdef';
process.env.VICECLIPS_PRIVATE_ACCESS_TOKEN=TOKEN;
process.env.VICECLIPS_WINDOWS_WORKER_TOKEN=WORKER_TOKEN;
process.env.NODE_ENV='test';
process.env.VICECLIPS_MAX_UPLOAD_BYTES='1048576';
const app=require('../server');
let server,base,tempDir;

test.before(async()=>{
  tempDir=await fs.mkdtemp(path.join(os.tmpdir(),'viceclips-highlight-test-'));
  const sourcePath=path.join(tempDir,'source.mp4');
  const header=Buffer.alloc(64);
  header.write('ftyp',4,'ascii');
  await fs.writeFile(sourcePath,header);
  app.locals.jobs.set('highlight-source-fixture',{
    id:'highlight-source-fixture',
    status:'completed',
    filePath:sourcePath,
    filename:'source.mp4',
    title:'Test stream',
    audioOnly:false,
    dir:tempDir,
    createdAt:Date.now()
  });
  server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  base='http://127.0.0.1:'+server.address().port;
});
test.after(async()=>{
  if(server) await new Promise(resolve=>server.close(resolve));
  if(tempDir) await fs.rm(tempDir,{recursive:true,force:true});
});

const customerHeaders={'X-ViceClips-Private-Token':TOKEN,'Content-Type':'application/json'};
const workerHeaders={'Authorization':'Bearer '+WORKER_TOKEN};
async function call(route,options={}){return fetch(base+route,options);}

test('Windows host receives highlight scan, returns timestamps, and receives a clip render task',async()=>{
  const created=await call('/api/highlights',{
    method:'POST',headers:customerHeaders,
    body:JSON.stringify({sourceId:'highlight-source-fixture',clipCount:4,clipSeconds:30,rightsConfirmed:true})
  });
  assert.equal(created.status,202);
  const task=await created.json();
  assert.ok(task.id);

  const heartbeat=await call('/api/worker/heartbeat',{method:'POST',headers:workerHeaders});
  assert.equal(heartbeat.status,200);
  const next=await call('/api/worker/next',{headers:workerHeaders});
  assert.equal(next.status,200);
  const nextData=await next.json();
  assert.equal(nextData.job.jobType,'analysis');
  assert.equal(nextData.job.id,task.id);

  const source=await call('/api/worker/highlights/'+task.id+'/source',{headers:workerHeaders});
  assert.equal(source.status,200);
  const sourceBytes=Buffer.from(await source.arrayBuffer());
  assert.equal(sourceBytes.toString('ascii',4,8),'ftyp');

  const progress=await call('/api/worker/highlights/'+task.id+'/progress',{
    method:'POST',headers:{...workerHeaders,'Content-Type':'application/json'},
    body:JSON.stringify({progress:80,message:'Ranking moments'})
  });
  assert.equal(progress.status,200);

  const result=await call('/api/worker/highlights/'+task.id+'/result',{
    method:'POST',headers:{...workerHeaders,'Content-Type':'application/json'},
    body:JSON.stringify({duration:180,sceneTimes:[15,18,23,35,75,83,97,120,125,130]})
  });
  assert.equal(result.status,200);
  assert.ok((await result.json()).suggestions>0);

  const state=await call('/api/highlights/'+task.id,{headers:customerHeaders});
  const stateData=await state.json();
  assert.equal(state.status,200);
  assert.equal(stateData.status,'completed');
  assert.ok(stateData.sceneCount>=10);
  assert.ok(stateData.suggestions.length>0);

  const clipResponse=await call('/api/clip',{
    method:'POST',headers:customerHeaders,
    body:JSON.stringify({
      sourceId:'highlight-source-fixture',start:15,end:45,
      aspectRatio:'1:1',layout:'fit',overlayText:'TEST BRAND',
      overlayColor:'#aabbcc',audioEnhance:true
    })
  });
  assert.equal(clipResponse.status,202);
  const clipTask=await clipResponse.json();

  const nextClip=await call('/api/worker/next',{headers:workerHeaders});
  const clipData=(await nextClip.json()).job;
  assert.equal(clipData.jobType,'clip');
  assert.equal(clipData.id,clipTask.id);
  assert.equal(clipData.aspectRatio,'1:1');
  assert.equal(clipData.layout,'fit');
  assert.equal(clipData.overlayText,'TEST BRAND');
  assert.equal(clipData.overlayColor,'#aabbcc');
  assert.equal(clipData.audioEnhance,true);

  const clipSource=await call('/api/worker/clips/'+clipTask.id+'/source',{headers:workerHeaders});
  assert.equal(clipSource.status,200);

  const output=Buffer.alloc(64);
  output.write('ftyp',4,'ascii');
  const uploaded=await call('/api/worker/clips/'+clipTask.id+'/file',{
    method:'PUT',
    headers:{...workerHeaders,'Content-Type':'application/octet-stream','Content-Length':String(output.length)},
    body:output
  });
  assert.equal(uploaded.status,200);
  const clipState=await call('/api/clip/'+clipTask.id,{headers:customerHeaders});
  const clipStateData=await clipState.json();
  assert.equal(clipState.status,200);
  assert.equal(clipStateData.status,'completed');
});
