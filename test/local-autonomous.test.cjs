'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {createRequire}=require('node:module');
const requireFromRepo=createRequire(path.join(__dirname,'..','package.json'));
const {openQueue}=requireFromRepo('./lib/queue.cjs');
const git=(repo,...args)=>execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','--no-replace-objects','-C',repo,...args],{encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe'],env:{PATH:'/usr/bin:/bin',HOME:'/nonexistent',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0'}}).trim();
function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'factory-autonomous-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const repo=path.join(root,'repo');fs.mkdirSync(repo);git(repo,'init','-q','-b','main');git(repo,'config','user.name','fixture');git(repo,'config','user.email','fixture@example.invalid');fs.writeFileSync(path.join(repo,'README.md'),'fixture\n');git(repo,'add','README.md');git(repo,'commit','-qm','fixture');git(repo,'remote','add','origin','https://example.invalid/local/fixture.git');return{root,repo,state:path.join(repo,'.factory-local')};}
function response(content,evalCount=100){return{ok:true,status:200,json:async()=>({message:{content},prompt_eval_count:0,eval_count:evalCount})};}
test('local autonomous intake researches, writes spec, auto-approves, rotates at 40k, and syncs builder commit to main', {timeout:120000}, async t=>{
  const {runLocalIntake}=await import('../bin/local-intake.js');const {runFactoryTick}=await import('../bin/factory-tick.js');
  const f=fixture(t);fs.writeFileSync(path.join(f.repo,'package-lock.json'),'pre-existing untracked operator file\n');const intake=await runLocalIntake({repo:f.repo,project:'fixture-project',prompt:'Add one minimal local feature and test it.'});assert.equal(intake.work.length,25);assert.equal(git(f.repo,'branch','--show-current'),'main');assert.equal(fs.readFileSync(path.join(f.repo,'package-lock.json'),'utf8'),'pre-existing untracked operator file\n');assert.equal(git(f.repo,'ls-tree','HEAD','package-lock.json'),'');assert.match(git(f.repo,'show','HEAD:agents/specs/'+intake.work+'/spec.md'),/Add one minimal local feature/);
  const stages={researcher:0,'spec-author':0,builder:0};let rotations=0,requestCount=0;const fence=String.fromCharCode(96).repeat(3);
  const fetchImpl=async(_url,init)=>{requestCount++;const req=JSON.parse(init.body);assert.equal(req.model,'qwen3.5');assert.deepEqual(req.options,{num_ctx:65536,temperature:0.1});assert.equal(req.stream,false);assert.equal(Object.hasOwn(req,'format'),false);assert.equal(req.messages[0].role,'system');const sys=req.messages[0].content;const role=(/Role: ([a-z-]+)/.exec(sys)||[])[1];assert.ok(role);const last=req.messages[req.messages.length-1].content;let payload,used=100;
    if(role==='researcher'){const n=stages.researcher++;payload=n===0?{action:'write',path:'agents/specs/'+intake.work+'/research/'+intake.work+'-research.md',content:'Research notes: minimal change.'}:{action:'finish',ok:true,summary:'Research complete'};}
    else if(role==='spec-author'){const n=stages['spec-author']++;payload=n===0?{action:'write',path:'agents/specs/'+intake.work+'/architecture.md',content:'Single module architecture.'}:n===1?{action:'write',path:'agents/specs/'+intake.work+'/tasks.md',content:'1. Implement one module; each step <40k tokens.'}:{action:'finish',ok:true,summary:'Spec and milestone plan complete'};}
    else if(role==='builder'){
      if(last.includes('Stop tool use')){rotations++;payload={completedSteps:['created result file'],files:['result.txt'],nextAction:'Continue with validation and finish.'};}
      else if(req.messages.some(m=>m.role==='user'&&m.content.includes('Resume from checkpoint:'))){payload={action:'finish',ok:true,summary:'Builder resumed, verified, and finished'};}
      else {const n=stages.builder++;if(n===0){payload={action:'write',path:'result.txt',content:'built before rotation\n'};used=20000;}else{payload={action:'write',path:'not-written-before-rotation.txt',content:'should not be processed'};used=20000;}}
    }else throw new Error('Unexpected role '+role);
    let text=JSON.stringify(payload);if(role==='researcher'&&stages.researcher===1)text='<think>ignore internal thought</think>\n'+fence+'json\n'+text+'\n'+fence;return response(text,used);
  };
  const env={...process.env,FACTORY_REPO:f.repo,FACTORY_STATE:f.state,FACTORY_PROJECT:'fixture-project',OLLAMA_URL:'http://127.0.0.1:11434/api/chat'};
  await runFactoryTick({env,fetchImpl});const q=openQueue(path.join(f.state,'queue.sqlite'),{leaseMs:900000});try{assert.equal(q.getTask('fixture-project',intake.work+'-research').status,'done');assert.equal(q.getTask('fixture-project',intake.work+'-spec').status,'pending');}finally{q.close();}
  await runFactoryTick({env,fetchImpl});
  const q2=openQueue(path.join(f.state,'queue.sqlite'),{leaseMs:900000});let revision;try{const spec=q2.getTask('fixture-project',intake.work+'-spec');assert.equal(spec.status,'done');revision=spec.evidence.specRevision;assert.match(revision,/^[a-f0-9]{40}$/);const implementationId=intake.work+'-impl-'+require('node:crypto').createHash('sha256').update(revision).digest('hex').slice(0,24);assert.equal(q2.getTask('fixture-project',implementationId).status,'pending');}finally{q2.close();}
  await runFactoryTick({env,fetchImpl});
  const q3=openQueue(path.join(f.state,'queue.sqlite'),{leaseMs:900000});try{const implId=intake.work+'-impl-'+require('node:crypto').createHash('sha256').update(revision).digest('hex').slice(0,24);assert.equal(q3.getTask('fixture-project',implId).status,'done');assert.equal(q3.getTask('fixture-project',intake.work+'-spec').evidence.specRevision,revision);}finally{q3.close();}
  assert.equal(rotations,1);assert.equal(git(f.repo,'branch','--show-current'),'main');assert.equal(fs.readFileSync(path.join(f.repo,'result.txt'),'utf8'),'built before rotation\n');assert.equal(fs.existsSync(path.join(f.repo,'not-written-before-rotation.txt')),false);assert.equal(fs.readFileSync(path.join(f.repo,'package-lock.json'),'utf8'),'pre-existing untracked operator file\n');assert.match(git(f.repo,'log','--oneline','--all'),/Factory local worker checkpoint/);assert.ok(requestCount>=9);
});
