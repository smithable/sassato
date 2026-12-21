import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { initWorkspace } from '../dist/admin.js';
import { Store } from '../dist/storage.js';
import { addTask, takeTask, submitTask, recordApiReview, reviewTask } from '../dist/tasks.js';
import { apiRequest, setApiTool, checkApiApproval } from '../dist/api-review.js';
import { requestStop } from '../dist/control.js';
import { installReplayConfiguration, recordInstallReview } from '../dist/standing-install.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const scope = { inputDigest:sha('synthetic input'), pull:null };

function fixture(t, submitted=scope) {
  const dir = mkdtempSync(join(tmpdir(),'api-review-'));
  const s = new Store(join(dir,'fixture.db'),'human',{create:true,managedCredentials:{}});
  t.after(() => {s.close();rmSync(dir,{recursive:true,force:true});});
  const provider='claude', model='claude-fable-5-2';
  initWorkspace(s,'fixture',{roles:[
    {name:'human',kind:'human'},
    {name:'builder',kind:'agent',provider:'codex',model:'gpt-6.3-astra'},
    {name:'same',kind:'agent',provider:'codex',model:'gpt-6.3-astra'},
    {name:'reader',kind:'agent',provider,model},
    {name:'second',kind:'agent',provider,model},
  ]});
  s.use('fixture');
  const keys=generateKeyPairSync('ed25519');
  const profile={provider,model,recorder:'second',toolDigest:sha('fixture-only'),install:true,
    publicKey:keys.publicKey.export({format:'der',type:'spki'}).toString('base64')};
  setApiTool(s,'reader',profile);
  const {id}=addTask(s,{title:'Fixture only',forRole:'builder',reviewRequired:true});
  s.actor='builder';
  takeTask(s,id);
  const {version}=submitTask(s,id,'Synthetic diff',['reader'],{apiScope:submitted});
  s.actor='second';
  const request=(input=scope,install)=>apiRequest(s,id,version,'reader',input,install);
  const record=(proof,input=scope,install)=>recordApiReview(s,id,version,'reader',input,proof,install);
  function attest(request, patch={}) {
    const verdict={decision:'approve', note:'Synthetic read',severity:'none',unresolved:false,reread:false,...patch};
    const bytes=Buffer.from(JSON.stringify({request,...verdict}));
    return {...verdict,signature:sign(null,bytes,keys.privateKey).toString('base64')};
  }
  return {s,dir,id,version,profile,request,record,attest};
}

test('CLI rehearsal: no live reviewer, actor distinct, immutable verdict and no replay',t=>{
  const {s,dir,id,version,attest}=fixture(t);
  const cli=(...args)=>spawnSync(process.execPath,['bin/sassato.js','api-review',...args,'--db',s.path,
    '--workspace','fixture','--as','second','--expect',String(version),'--json'],{encoding:'utf8'});
  const input=join(dir,'scope.json'), proof=join(dir,'proof.json');
  writeFileSync(input,JSON.stringify(scope));
  const prepare=cli('prepare',id,'reader',input);
  assert.equal(prepare.status,0,prepare.stderr);
  writeFileSync(proof,JSON.stringify(attest(JSON.parse(prepare.stdout))));
  const run=()=>cli('record',id,'reader',input,proof);
  const result=run();
  assert.equal(result.status,0,result.stderr);
  assert.equal(s.task(id).reviewed_by,'reader');
  const event=s.get("SELECT actor,detail FROM events WHERE action='review-approved'");
  const detail=JSON.parse(event.detail);
  assert.equal(event.actor,'second');
  assert.equal(detail.api_review.reviewer,'reader');
  assert.equal(detail.actor_model.session,null);
  assert.equal(detail.actor_model.family,'fable');
  assert.equal(detail.recorder_model.family,'fable');
  assert.notEqual(run().status,0);
  assert.equal(s.task(id).version,version+1);
  assert.equal(s.get('SELECT count(*) n FROM standing_install_reviews').n,0);
});

test('reject, require a new submission and bind the prior rejection to the reread',t=>{
  const {s,id,request,record,attest}=fixture(t);
  const proof=attest(request(),{decision:'reject',severity:'high',unresolved:true,reread:true});
  assert.equal(record(proof).status,'doing');
  assert.throws(()=>record(proof));
  s.actor='builder';
  const {version}=submitTask(s,id,'Fixed fixture',['reader'],{apiScope:scope});
  s.actor='second';
  const next=apiRequest(s,id,version,'reader',scope);
  assert.ok(next.rejection);
  assert.throws(()=>recordApiReview(s,id,version,'reader',scope,proof),/signature/);
  assert.equal(recordApiReview(s,id,version,'reader',scope,attest(next)).reviewed_by,'reader');
});

test('unknown, altered and unresolved evidence fail closed, for the enrolled recorder',t=>{
  const {s,id,version,request,record,attest,profile}=fixture(t);
  const challenge=request(), proof=attest(challenge);
  assert.throws(()=>request(),/already requested/);
  assert.throws(()=>record(attest({...challenge,nonce:'changed'})),/signature/);
  assert.throws(()=>request({...scope,inputDigest:sha('other input')}),/scope/);
  assert.throws(()=>setApiTool(s,'reader',profile),/human/);
  assert.throws(()=>apiRequest(s,id,version,'second',scope),/absent/);
  for(const field of ['workspace','submission','epoch','model','tier','family','database','toolDigest','task','inputDigest']) {
    assert.throws(()=>record(attest({...challenge,[field]:'altered'})),/signature/);
  }
  for(const patch of [{note:'changed'},{decision:'reject'},{signature:'text'},{severity:'low'}])
    assert.throws(()=>record({...proof,...patch}),/signature/);
  for(const patch of [{unresolved:true},{reread:true},{severity:'high'}])
    assert.throws(()=>record(attest(challenge,patch)),/Unresolved/);
  s.actor='human';
  for(const reviewer of ['same','builder']){
    setApiTool(s,reviewer,{...profile,provider:'codex',model:'gpt-6.3-astra'});
    assert.throws(()=>apiRequest(s,id,version,reviewer,scope),/independent|placement/);
  }
  assert.equal(s.task(id).version,version);
});

test('revocation, rotation, competing review and STOP invalidate pending evidence',t=>{
  const {s,id,version,request,record,attest,profile}=fixture(t);
  const proof=attest(request());
  s.actor='human';
  setApiTool(s,'reader');
  assert.throws(()=>record(proof),/revoked/);
  setApiTool(s,'reader',profile);
  s.actor='second';
  assert.throws(()=>record(proof),/signature/);
  assert.throws(()=>request(),/already requested/);
  const fresh=proof;
  s.actor='human';
  requestStop(s,['reader']);
  assert.throws(()=>record(fresh),/STOP/);
  assert.equal(s.task(id).version,version);
});

test('a concurrent verdict supersedes the signed version',t=>{
  const {s,id,version,request,record,attest}=fixture(t);
  const proof=attest(request());
  const other=new Store(s.path,'reader',{managedCredentials:{}});
  try {
    other.use('fixture');
    reviewTask(other,id,{expected_version:version,approve:false,note:'Needs revision'});
  } finally {other.close();}
  assert.throws(()=>record(proof),/pending review/);
  assert.equal(s.task(id).status,'doing');
});

test('install scope, replay and baseline are atomic with the review, revocation invalidates use',t=>{
  const input={...scope,pull:{repository:'smithable/sassato',number:1,head:'a'.repeat(40),tree:'b'.repeat(40)}};
  const {s,id,version,request,record,attest}=fixture(t,input);
  const baseline={commit:'c'.repeat(40),build:'d'.repeat(16)};
  const evidence={pull:1,head:input.pull.head,tree:input.pull.tree,baselineCommit:baseline.commit,
    baselineBuild:baseline.build,replayBuild:'e'.repeat(16),replayConfig:installReplayConfiguration(s).configurationFingerprint};
  const proof=attest(request(input,evidence));
  const apply=(signed,install,installed)=>s.tx(()=>{
    record(signed,input,install);
    return recordInstallReview(s,id,install,installed);
  });
  assert.throws(()=>record(proof,input),/signature/);
  assert.throws(()=>record(proof,input,{...evidence,tree:'f'.repeat(40)}),/scope/);
  assert.throws(()=>record(proof,input,{...evidence,replayBuild:'f'.repeat(16)}),/signature/);
  assert.throws(()=>apply(proof,evidence,{...baseline,build:'f'.repeat(16)}),/baseline/);
  const bad={...evidence,replayConfig:'f'.repeat(64)};
  assert.throws(()=>apply(proof,bad,baseline),/scope/);
  const other=fixture(t,input);
  const invalid=other.attest(other.request(input,bad));
  assert.throws(()=>other.s.tx(()=>{other.record(invalid,input,bad);recordInstallReview(other.s,other.id,bad,baseline);}),/fingerprint/);
  assert.equal(s.task(id).version,version);
  assert.equal(apply(proof,evidence,baseline).receipt,'IR1');
  assert.equal(s.get('SELECT reviewer FROM standing_install_reviews').reviewer,'reader');
  s.actor='human';
  setApiTool(s,'reader');
  assert.throws(()=>checkApiApproval(s,id),/revoked/);
});

test('an author cannot solicit or suppress a verdict as recorder, even if enrolled',t=>{
  const {s,id,profile,request,record,attest}=fixture(t);
  const proof=attest(request());
  for(const role of ['builder','same','human','reader']) {
    s.actor=role;
    assert.throws(()=>request(),/recorder/);
    assert.throws(()=>record(proof),/recorder/);
  }
  s.actor='human';
  setApiTool(s,'reader',{...profile,recorder:'builder'});
  s.actor='builder';
  assert.throws(()=>request(),/recorder/);
  assert.throws(()=>record(proof),/recorder/);
  assert.equal(s.task(id).reviewed_by,null);
});
