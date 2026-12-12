// Copied to a temporary provider-named script by the integration test. No model calls.
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { existsSync,writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
// A successor the supervisor started has no channel to a test: it says nothing and waits for its signal.
const tell=message=>{if(process.send)process.send(message);};
if(!process.send)setInterval(()=>{},1000);
const moduleAt=name=>import(pathToFileURL(process.env.SASSATO_SUCCESSOR_DIST+'/'+name+'.js').href);
const {Store}=await moduleAt('storage');
const {registerFixtureBootstrap}=await moduleAt('supervisor-bootstrap');
const {acknowledgeFixtureRecovery,saveFixtureReady}=await moduleAt('fixture-recovery');
const {wake}=await moduleAt('wake');
const options={managedCredentials:{generation:process.env.SASSATO_WORKER_GENERATION,token:process.env.SASSATO_WORKER_TOKEN}};
const open=mode=>{const s=new Store(process.env.SASSATO_SUCCESSOR_DB,process.env.SASSATO_FIXTURE_ROLE??'builder',{...options,managedWriteMode:mode});s.use('demo');return s;};
let store=open('bootstrap'),acting=false,barrier=false;
let allowReconcile;
const reconciliationGate=new Promise(resolve=>{allowReconcile=resolve;});
process.on('message',message=>{
  const reply=value=>tell({request:message.request,...value});
  try {
    if(message.type==='exit'){store.close();process.exit(0);}
    if(message.type==='allow-reconcile'){allowReconcile();reply({allowed:true});return;}
    if(message.type==='tool'){
      if(!acting || barrier){reply({blocked:true});return;}
      writeFileSync(message.path,message.content);reply({written:true});return;
    }
    if(message.type==='orphan'){
      // A grandchild whose parent ends at once: reparented, out of the group, still carrying what it inherited.
      const middle="const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});c.unref();process.stdout.write(String(c.pid))";
      reply({pid:Number(execFileSync(process.execPath,['-e',middle]))});return;
    }
    if(message.type==='wait'){
      // The real waiter path, as the role would run it: it ends at once when urgent mail already waits.
      wake(store,{idleMinutes:1,settle:0}).then(result=>reply({woke:true}),error=>reply({error:error.message}));return;
    }
    if(message.type==='drain'){
      barrier=true;
      const row=saveFixtureReady(store,message.transition,message.report,{nonce:message.nonce,generation:Number(process.env.SASSATO_WORKER_GENERATION),tool_start_blocked:true,inventory_complete:true,active_jobs:[]});
      reply({ready:row});return;
    }
    reply({error:'Unsupported fixture message'});
  }catch(error){reply({error:error.message});}
});
try {
  tell({booting:true});
  const gate=await registerFixtureBootstrap(store,process.env.SASSATO_SUCCESSOR_TRANSITION,process.env.SASSATO_SUCCESSOR_LAUNCH_TOKEN);
  if(!gate.released){tell({cancelled:gate.reason});store.close();process.exit(0);}
  tell({released:true});
  // A successor the supervisor started takes nothing from a test's environment: a file beside the program holds it.
  if(process.env.FIXTURE_PAUSE_RECONCILE==='1'||existsSync(new URL('pause-reconcile',import.meta.url)))await reconciliationGate;
  store.close();store=open('reconcile');
  const result=acknowledgeFixtureRecovery(store,process.env.SASSATO_SUCCESSOR_TRANSITION,randomUUID());
  store.close();store=open('normal');acting=true;tell({acting:result});
}catch(error){tell({fatal:error.message});store.close();process.exit(1);}
