const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createLanding}=require('../bin/land.cjs');
const base='a'.repeat(40),commit='b'.repeat(40);
const args={cwd:'/unused',branch:'main',repo:'owner/repo',base,commit,slotId:'slot',claimId:'claim',builderId:'builder'};
const noGit=()=>assert.fail('git called');
function fixture(run=noGit, modify=receipt=>receipt) {
  const receipt=issuer=>async (kind,binding)=>modify({kind,binding:{...binding},issuer,passed:true});
  return createLanding({testIssuer:'test-service',reviewIssuer:'review-service',
    verifyTests:receipt('test-service'),verifyReview:receipt('review-service')},run);
}
test('rejects legacy booleans, cloned permits and permits from other instances',async()=>{
  const helper=fixture(), evidence=await helper.collect(args);
  for(const forged of [{unit:{commit,passed:true},runtime:{commit,passed:true},review:{commit,passed:true}}, {...evidence}])
    assert.throws(()=>helper.land({...args,evidence:forged}),/evidence/);
  assert.throws(()=>fixture().land({...args,evidence}),/evidence/);
});
test('rejects wrong kind, failed runtime, stale test commit, and non-independent review',async()=>{
  for(const [kind,modify] of [
    ['unit',r=>({...r,kind:'runtime'})],
    ['runtime',r=>({...r,passed:false})],
    ['unit',r=>({...r,binding:{...r.binding,commit:base}})],
    ['review',r=>({...r,issuer:'builder'})],
    ['review',r=>({...r,binding:{...r.binding,base:commit}})],
    ['review',()=>null]
  ]) await assert.rejects(fixture(noGit,r=>r.kind===kind?modify(r):r).collect(args),new RegExp(kind+' evidence'));
  await assert.rejects(fixture().collect({...args,builderId:'review-service'}),/binding/);
});
test('permit cannot be redirected to another landing target or claim',async()=>{
  const helper=fixture(), evidence=await helper.collect(args);
  for(const mismatched of [{commit:base},{base:commit},{branch:'other'},{repo:'other/repo'},
    {cwd:'/other'},{slotId:'other'},{claimId:'other'},{builderId:'other'}])
    assert.throws(()=>helper.land({...args,...mismatched,evidence}),/evidence/);
});
test('moved remote blocks push',async()=>{
  const helper=fixture((_,a)=>{assert.notEqual(a[0],'push');return commit});
  const evidence=await helper.collect(args);
  assert.throws(()=>helper.land({...args,evidence}),/base moved/);
});
test('checks ancestry, pushes without force, verifies remote, and consumes permit',async()=>{
  let head=base;const seen=[];
  const helper=fixture((_,a)=>{seen.push(a);if(a[0]==='push'){
    assert.deepEqual(a,['push','https://github.com/owner/repo.git',commit+':refs/heads/main']);head=commit;
  }return head});
  const evidence=await helper.collect(args);
  assert.equal(helper.land({...args,evidence}),commit);
  assert.throws(()=>helper.land({...args,evidence}),/evidence/);
  assert.deepEqual(seen.map(a=>a[0]),['check-ref-format','ls-remote','merge-base','push','ls-remote']);
});
test('uncertain push verification does not allow retry with the same permit',async()=>{
  let pushes=0;
  const helper=fixture((_,a)=>{if(a[0]==='push') pushes++;return base});
  const evidence=await helper.collect(args);
  assert.throws(()=>helper.land({...args,evidence}),/reconcile remote/);
  assert.throws(()=>helper.land({...args,evidence}),/evidence/);
  assert.equal(pushes,1);
});
