#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);
const {openQueue}=require('../lib/queue.cjs');
const {createCoordinator}=require('../lib/coordinator.cjs');
const {createLocalCustody}=require('../lib/local-custody.cjs');
const {loadRolePacket}=require('../lib/project.cjs');
import {runGatewayTask,runIsolatedCommand} from '../lib/model-worker.js';
const REV=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const git=(cwd,...args)=>require('node:child_process').execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','commit.gpgsign=false','--no-replace-objects','-C',cwd,...args],{encoding:'utf8',timeout:30000,maxBuffer:1048576,stdio:['ignore','pipe','pipe'],env:{PATH:'/usr/bin:/bin',HOME:'/nonexistent',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0',GIT_NO_REPLACE_OBJECTS:'1'}}).trim();
function native(p){const a=path.resolve(p);if(a==='/mnt'||a.startsWith('/mnt/'))throw new Error('Factory repo/state must use native WSL filesystem, not /mnt/c');return a;}
function privateDir(p){fs.mkdirSync(p,{recursive:true,mode:0o700});const s=fs.lstatSync(p);if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==process.getuid()||fs.realpathSync(p)!==path.resolve(p))throw new Error('Unsafe private directory '+p);fs.chmodSync(p,0o700);if(fs.statSync(p).mode&0o077)throw new Error('Directory must be mode 0700: '+p);}
function excludeState(repo,state){const f=path.join(repo,'.git','info','exclude');const entry=path.relative(repo,state).replaceAll('\\','/')+'/';let c=fs.existsSync(f)?fs.readFileSync(f,'utf8'):'';if(!c.split(/\r?\n/).includes(entry))fs.appendFileSync(f,(c&&!c.endsWith('\n')?'\n':'')+entry+'\n',{mode:0o600});}
function copyBundle(checkout,state,commit){if(!REV.test(commit))throw new Error('Invalid bundle commit');const name='checkpoint-'+randomUUID().replaceAll('-','')+'.bundle';const rel='.factory-export-'+randomUUID().replaceAll('-','')+'.bundle';const out=runIsolatedCommand(checkout,'git bundle create /workspace/'+rel+' HEAD');if(out.exitCode!==0)throw new Error('Could not create isolated Git bundle: '+out.stderr.slice(0,800));const src=path.join(checkout,rel);const st=fs.lstatSync(src);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size<1||st.size>512*1024*1024)throw new Error('Unsafe or oversized Git bundle');const dest=path.join(state,name);fs.copyFileSync(src,dest,fs.constants.COPYFILE_EXCL);fs.chmodSync(dest,0o600);fs.unlinkSync(src);return name;}
function mergeBundle(repo,state,name,commit){if(!/^checkpoint-[a-f0-9]{32}\.bundle$/.test(name)||!REV.test(commit))throw new Error('Invalid checkpoint bundle reference');const bundle=path.join(state,name);const st=fs.lstatSync(bundle);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>512*1024*1024)throw new Error('Unsafe checkpoint bundle');
  // Fetch and fast-forward on main only; never force or create a branch.
  if(git(repo,'branch','--show-current')!=='main'||git(repo,'status','--porcelain','--untracked-files=no'))throw new Error('Main must be clean before integrating worker commit');
  try{git(repo,'merge-base','--is-ancestor',commit,'HEAD');fs.unlinkSync(bundle);return;}catch{}
  git(repo,'fetch','--no-tags',bundle,commit);git(repo,'merge','--ff-only',commit);fs.unlinkSync(bundle);
}
function shellResult(checkout,cmd){const r=runIsolatedCommand(checkout,cmd);if(r.exitCode!==0)throw new Error('Isolated Git transfer failed: '+r.stderr.slice(0,1000));return r.stdout.trim();}
function makePacket(checkout,context,baseRevision){const taskId=context.taskId;const packet=loadRolePacket(checkout,{revision:context.revision,role:context.role,workId:context.workId,taskId,dependencies:context.dependencies||[]});let research;
  try{const rp=loadRolePacket(checkout,{revision:baseRevision,role:'researcher',workId:context.workId,taskId:context.workId+'-research'});research=rp.untrustedRepositoryContext.specSections.research;}catch{}
  return{...context,untrustedRepositoryContext:{...packet.untrustedRepositoryContext,researchFindings:research}};
}
async function autoApproveCompleted(queue,repo,project){const root=path.join(repo,'agents','specs');if(!fs.existsSync(root))return;for(const work of fs.readdirSync(root)){if(!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(work))continue;const spec=queue.getTask(project,work+'-spec');if(!spec||spec.status!=='done'||spec.payload?.autoApprove!==true)continue;const revision=spec.evidence?.specRevision;if(!REV.test(revision||''))continue;const impl=work+'-impl-'+createHash('sha256').update(revision).digest('hex').slice(0,24);if(!queue.getTask(project,impl))continue;queue.approve({eventId:'local-auto-approval:'+project+':'+work+':'+revision,project,work,revision});}}
export async function runFactoryTick({env=process.env,complete,onProgress}={}){
  if(process.platform!=='linux'||process.getuid?.()===0)throw new Error('Rootless Linux host required');process.umask(0o077);
  if(typeof complete!=='function')throw new Error('Factory ticks must run through the Gateway model runtime');
  if(!env.FACTORY_REPO)throw new Error('FACTORY_REPO and FACTORY_PROJECT are required');const repo=native(env.FACTORY_REPO);const project=env.FACTORY_PROJECT;if(!repo||!project||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(project))throw new Error('FACTORY_REPO and valid FACTORY_PROJECT are required');
  const state=native(env.FACTORY_STATE||path.join(repo,'.factory-local'));privateDir(state);const custodyRoot=path.join(state,'custody');privateDir(custodyRoot);excludeState(repo,state);
  if(git(repo,'rev-parse','--show-toplevel')!==fs.realpathSync(repo)||git(repo,'branch','--show-current')!=='main')throw new Error('FACTORY_REPO must be its main-branch Git root');if(git(repo,'status','--porcelain','--untracked-files=no'))throw new Error('FACTORY_REPO main must have no tracked changes at tick start');
  const remote=git(repo,'remote','get-url','origin');const target={project,repository:remote,branch:'main'};const queuePath=path.join(state,'queue.sqlite');const queue=openQueue(queuePath,{leaseMs:15*60*1000});fs.chmodSync(queuePath,0o600);
  const actualBases=new Map(),slots=new Map(),prepared=new Set();let coordinator;
  const custody=createLocalCustody({root:custodyRoot,sources:[{target,directory:repo}],inspect:async slot=>{const out=shellResult(slot.checkout,'git rev-parse --verify HEAD^{commit} && git merge-base --is-ancestor '+slot.revision+' HEAD');const h=out.split(/\s+/)[0];if(!REV.test(h))throw new Error('Invalid inspected candidate');return h;}});
  const prepare=(t,revision)=>{const p=custody.prepare(t);actualBases.set(p.checkout,p.revision);prepared.add(p.checkout);return{checkout:p.checkout,revision:revision||p.revision};};
  const repoFor=(t)=>{if(t.project!==project||t.branch!=='main'||t.repository!==remote)throw new Error('Unregistered local target');return repo;};
  const resolveSpec=(t,work,revision)=>{const r=repoFor(t);if(!REV.test(revision||''))throw new Error('Invalid spec commit');git(r,'cat-file','-e',revision+':agents/specs/'+work+'/spec.md');git(r,'merge-base','--is-ancestor',revision,'main');return revision;};
  coordinator=createCoordinator({queue,routes:[{account:'local',group:'-1',topic:'1',project,repository:remote,branch:'main',approvers:[]}],authenticate:async()=>null,prepare,query:async()=>'',resolveSpec,
    dispatch:async({target:t,checkout,token,context,prompt,checkpoint})=>{
      const r=repoFor(t);const base=actualBases.get(checkout);if(!base)throw new Error('Missing checkout base pin');
      if(typeof onProgress==='function')try{await onProgress({phase:'task-started'});}catch{}
      const slot=custody.reserve({target,checkout,revision:base,token});slots.set(checkout,slot);
      try{
        const pinnedContext={...context,revision:context.revision||base};let effectiveContext=makePacket(checkout,pinnedContext,base);
        if(checkpoint?.artifactCommit&&checkpoint?.bundleName){const bundle=path.join(state,checkpoint.bundleName);const st=fs.lstatSync(bundle);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1)throw new Error('Invalid resume bundle');const dest=path.join(checkout,'.factory-resume.bundle');fs.copyFileSync(bundle,dest,fs.constants.COPYFILE_EXCL);shellResult(checkout,'git fetch --no-tags /workspace/.factory-resume.bundle '+checkpoint.artifactCommit+' && git merge-base --is-ancestor '+base+' '+checkpoint.artifactCommit+' && git checkout --detach '+checkpoint.artifactCommit+' && rm -f /workspace/.factory-resume.bundle');effectiveContext={...effectiveContext,revision:checkpoint.artifactCommit};}
        let heartbeat=Promise.resolve();const timer=setInterval(()=>{heartbeat=heartbeat.then(()=>coordinator.workerReceipt(token,{kind:'checkpoint',checkpoint:{...(checkpoint||{}),nextAction:'Gateway model worker is active; continue from the current action.'}})).catch(e=>console.error('lease renewal failed:',e.message));if(typeof onProgress==='function')try{onProgress({phase:'task-active'});}catch{}},5*60*1000);timer.unref?.();
        let receipt;try{receipt=await runGatewayTask({checkout,context:effectiveContext,prompt,checkpoint,complete});}finally{clearInterval(timer);await heartbeat;}
        if(receipt.kind==='rotate'){
          const head=await custody.candidate(slot,{token,slotId:slot.id,base});if(head!==receipt.checkpoint.artifactCommit)throw new Error('Rotation commit failed custody verification');
          const bundleName=copyBundle(checkout,state,head);const cp={...receipt.checkpoint,bundleName,sourceBase:base};delete cp.transcript;receipt={...receipt,checkpoint:cp};
          await coordinator.workerReceipt(token,receipt);
        }else if(receipt.kind==='finish'&&receipt.ok){
          const head=await custody.candidate(slot,{token,slotId:slot.id,base});if(head!==receipt.evidence?.commit)throw new Error('Completion commit failed custody verification');
          const bundleName=copyBundle(checkout,state,head);mergeBundle(r,state,bundleName,head);
          await coordinator.workerReceipt(token,receipt);
          if(context.role==='spec-author')await queue.approve({eventId:'local-auto-approval:'+project+':'+context.workId+':'+receipt.specRevision,project,work:context.workId,revision:receipt.specRevision});
        }else await coordinator.workerReceipt(token,receipt);
        if(checkpoint?.bundleName&&/^checkpoint-[a-f0-9]{32}\.bundle$/.test(checkpoint.bundleName)){const oldBundle=path.join(state,checkpoint.bundleName);if(fs.existsSync(oldBundle))fs.unlinkSync(oldBundle);}
      }finally{const active=slots.get(checkout);if(active){custody.release(active);slots.delete(checkout);}prepared.delete(checkout);actualBases.delete(checkout);}
    }});
  try{await autoApproveCompleted(queue,repo,project);let tasksProcessed=0;let lastTask=null;for(;;){const claim=await coordinator.start(project);if(!claim)break;tasksProcessed++;lastTask=claim.id;if(typeof onProgress==='function')try{await onProgress({phase:'task-finished',tasksProcessed});}catch{}await autoApproveCompleted(queue,repo,project);}return{started:tasksProcessed>0,tasksProcessed,lastTask,project,main:git(repo,'rev-parse','HEAD')};}
  finally{for(const checkout of [...prepared]){try{const slot=slots.get(checkout);if(slot){custody.release(slot);slots.delete(checkout);}else custody.discard(checkout);}catch{}prepared.delete(checkout);}queue.close();}
}
const entry=fileURLToPath(import.meta.url);if(process.argv[1]&&path.resolve(process.argv[1])===entry){runFactoryTick().then(result=>{console.log(JSON.stringify(result));}).catch(e=>{console.error(e.stack||e);process.exitCode=1;});}
