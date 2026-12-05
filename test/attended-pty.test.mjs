import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { execFileSync,spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync,existsSync,readFileSync,rmSync,statSync,writeFileSync,mkdirSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const helper=fileURLToPath(new URL('../bin/attended-pty.py',import.meta.url));
const logPart=4*1024*1024;
const input=Buffer.alloc(512*1024);
for(let i=0;i<input.length;i++) input[i]=i%251;

async function until(check,label){
  const deadline=Date.now()+6000;
  while(!check()){
    if(Date.now()>deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(20);
  }
}

test('the PTY preserves queued input and drains output through backpressure and detach',{skip:process.platform!=='linux',timeout:20000},async()=>{
  // Keep the Unix socket pathname short to match the holder's production constraint.
  const dir=mkdtempSync('/tmp/sas-pty-');
  const fixture=join(dir,'provider.py'), socketPath=join(dir,'terminal.sock');
  const log=join(dir,'terminal.log'), ready=join(dir,'ready'), emit=join(dir,'emit');
  const drain=join(dir,'drain'), read=join(dir,'read'), finish=join(dir,'finish');
  const readAfterDetach=join(dir,'read-after-detach');
  const slowDrained=join(dir,'slow-drained');
  writeFileSync(fixture,`
import os
import tty
from pathlib import Path
from time import sleep

def wait(name):
    while not Path(name).exists():
        sleep(0.01)

tty.setraw(0)
Path("ready").write_text(str(os.getpid()))
wait("emit")
for number in range(129):
    chunk = bytes([number]) * 65536
    rest = memoryview(chunk)
    while rest:
        rest = rest[os.write(1, rest):]
os.write(1, b"after-log-limit")
wait("drain")
with open("read.partial", "wb") as saved:
    left = 512 * 1024
    while left:
        data = os.read(0, min(left, 65536))
        saved.write(data)
        left -= len(data)
os.rename("read.partial", "read")
wait("drain-after-detach")
with open("read-after-detach.partial", "wb") as saved:
    left = 32 * 1024
    while left:
        data = os.read(0, left)
        saved.write(data)
        left -= len(data)
os.rename("read-after-detach.partial", "read-after-detach")
wait("emit-while-paused")
for _ in range(32):
    rest = memoryview(chunk)
    while rest:
        rest = rest[os.write(1, rest):]
os.write(1, b"after-slow-attachment")
Path("slow-drained").touch()
wait("finish")
os.write(1, b"final-words")
`);
  const python=execFileSync('python3',['-c','import sys; print(sys.executable)'],{encoding:'utf8'}).trim();
  const holder=spawn(python,['-B',helper,'holder',dir,python,fixture],{cwd:dir,stdio:'ignore'});
  const exited=once(holder,'exit');
  let client, ended=false;
  const exit=exited.then(result=>{ended=true;return result;});
  try{
    await until(()=>existsSync(ready),'provider readiness');
    client=createConnection(socketPath);
    let received=0, last=Buffer.alloc(0);
    client.on('data',data=>{
      received+=data.length;
      last=Buffer.concat([last,data]).subarray(-64);
    });
    client.on('error',()=>{});
    await once(client,'connect');
    client.write(input);
    // Let the holder reach the full PTY input buffer before the provider writes output.
    await delay(200);
    writeFileSync(emit,'');
    await until(()=>last.includes('after-log-limit'),'live output past the log limit before input is read');
    assert.equal(received,129*65536+'after-log-limit'.length);
    // 129 chunks of 64 KiB and the marker: two full parts were dropped or rotated, the newest bytes are in the last.
    const kept=()=>[readFileSync(log+'.1'),readFileSync(log)];
    const written=Buffer.concat([...Array.from({length:129},(_,number)=>Buffer.alloc(65536,number)),Buffer.from('after-log-limit')]);
    assert.ok(kept()[0].equals(written.subarray(logPart,2*logPart)),'the rotated part is the second one');
    assert.ok(kept()[1].equals(written.subarray(2*logPart)),'the log has what follows it');
    for(const file of [log,log+'.1']) assert.equal(statSync(file).mode&0o777,0o600);
    writeFileSync(drain,'');
    await until(()=>existsSync(read),'the queued input to drain');
    assert.deepEqual(readFileSync(read),input);
    const detached=once(client,'close');
    client.end();
    await detached;
    client=createConnection(socketPath);
    let replay=Buffer.alloc(0);
    client.on('error',()=>{});
    client.on('data',data=>{replay=Buffer.concat([replay,data]);});
    await once(client,'connect');
    await until(()=>replay.includes('after-log-limit'),'recent output on reattach');
    assert.equal(replay.length,65536);
    // Let the holder consume this attachment's input and EOF before the provider reads again.
    const queued=input.subarray(0,32*1024);
    const detachedAgain=once(client,'close');
    client.end(queued);
    await detachedAgain;
    assert.equal(existsSync(readAfterDetach),false);
    writeFileSync(join(dir,'drain-after-detach'),'');
    await until(()=>existsSync(readAfterDetach),'the provider to read input after detach');
    assert.deepEqual(readFileSync(readAfterDetach),queued);
    client=createConnection(socketPath);
    client.on('error',()=>{});
    const [initialReplay]=await once(client,'data');
    assert.ok(initialReplay.length>0);
    client.pause();
    let slowClosed=false;
    client.once('close',()=>{slowClosed=true;});
    writeFileSync(join(dir,'emit-while-paused'),'');
    await until(()=>existsSync(slowDrained),'provider output to drain while the attachment is paused');
    client.resume();
    await until(()=>slowClosed,'the slow attachment to close');
    client=createConnection(socketPath);
    let recent=Buffer.alloc(0);
    client.on('error',()=>{});
    client.on('data',data=>{recent=Buffer.concat([recent,data]);});
    await until(()=>recent.includes('after-slow-attachment'),'recent output after a slow attachment');
    writeFileSync(finish,'');
    await until(()=>ended,'holder exit');
    assert.deepEqual(await exit,[0,null]);
    await until(()=>recent.includes('final-words'),'the last output to reach the attachment');
    const result=JSON.parse(readFileSync(join(dir,'holder-result.json'),'utf8'));
    assert.equal(result.reaped,true);
    assert.equal(result.wait_status,0);
    assert.equal(result.terminal_log_truncated,true);
    assert.equal(result.terminal_log_failed,false);
    assert.ok(readFileSync(log).includes('after-slow-attachmentfinal-words'),'the newest output, said just before the exit, is in the log');
    assert.equal(statSync(log+'.1').size,logPart);
  }finally{
    client?.destroy();
    if(!ended&&existsSync(ready)){
      try{process.kill(Number(readFileSync(ready,'utf8')),'SIGKILL');}
      catch(error){if(error.code!=='ESRCH') throw error;}
      await Promise.race([exit,delay(500)]);
    }
    if(!ended){
      holder.kill();
      await exit;
    }
    rmSync(dir,{recursive:true,force:true});
  }
});

test('a terminal log that cannot be written stops without raising, so the holder keeps relaying',()=>{
  const dir=mkdtempSync(join(tmpdir(),'sassato-pty-log-'));
  try{
    // A directory where the older part would go makes the rotation fail.
    mkdirSync(join(dir,'terminal.log.1'));
    const script=`import importlib.util,sys
spec=importlib.util.spec_from_file_location('holder',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
log=m.TerminalLog(sys.argv[2]);log.write(b'x'*(m.TERMINAL_LOG_PART+1));log.write(b'more');log.close()
again=m.TerminalLog(sys.argv[2]);again.write(b'y')
print(log.failed,again.failed)`;
    const out=execFileSync('python3',['-B','-c',script,fileURLToPath(new URL('../bin/attended-pty.py',import.meta.url)),dir],{encoding:'utf8',timeout:20000});
    assert.equal(out.trim(),'True True');
  }finally{rmSync(dir,{recursive:true,force:true});}
});
