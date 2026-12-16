import { Store } from './storage.js';
import { AppError } from './errors.js';
import { runJob, type RunOptions } from './jobs.js';

type Request = { path:string; workspace:string; role:string; options:RunOptions };
process.once('message',async ({path,workspace,role,options}:Request)=>{
  let store:Store|undefined, reason='';
  let reported=false;
  function report(message:object) {
    if(reported)return;
    reported=true;
    if(process.connected)process.send!(message,()=>{if(process.connected)process.disconnect();});
  }
  try {
    store=new Store(path,role);
    store.use(workspace);
    const code=await runJob(store,{...options,wait:false,log:line=>{reason=line;},
      admitted:id=>report({id,code:0})});
    report({code,error:reason||'Job refused'});
    process.exitCode=code;
  } catch(error) {
    const code=error instanceof AppError?error.code:2;
    report({code,error:error instanceof Error?error.message:String(error)});
    process.exitCode=code;
  } finally {store?.close();}
});
