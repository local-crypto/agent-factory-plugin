// Coordinator only: evidence must come from verified runner receipts, not repo files.
const {execFileSync}=require('node:child_process');
const {createLandingEvidence}=require('../lib/landing-evidence.cjs');
function createLanding(authorities, run = execFileSync) {
  const {collect, consume}=createLandingEvidence(authorities);
  function land(request) {
  const target={...request};
  const {cwd,branch,repo,base,commit,evidence}=target;
    const sha=/^[0-9a-f]{40}$/;
    if(!sha.test(base)||!sha.test(commit)||!/^([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)$/.test(repo)||!branch||branch.startsWith('-')) throw Error('Invalid landing target');
    consume(target,evidence);
    const git=(...a)=>run('git',a,{cwd,encoding:'utf8',timeout:120000}).trim();
    const ref='refs/heads/'+branch;
    git('check-ref-format',ref);
    const url='https://github.com/'+repo+'.git';
    const head=()=>git('ls-remote','--exit-code',url,ref).split(/\s+/)[0];
    if(head()!==base) throw Error('Remote base moved; integrate and revalidate');
    git('merge-base','--is-ancestor',base,commit);
    git('push',url,commit+':'+ref);
    if(head()!==commit) throw Error('Push verification inconclusive; reconcile remote before retry');
    return commit;
  }
  return Object.freeze({collect,land});
}
module.exports={createLanding};
