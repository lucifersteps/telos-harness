import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFile,readFile} from 'node:fs/promises';
import {StreaksAdapter,fingerprintTask,habitDay,parseCSV} from '../adapters/streaks/index.mjs';

const now = new Date('2026-10-30T04:00:00Z');
const day = '2026-10-30';
const binding = () => ({version:1,timezone:'Asia/Shanghai',day_start:'04:00',target:{name:'读一页',kind:'positive',frequency:'daily',target:1,task_id:'real-test-id'},shortcuts:{
  read:{name:'read; $(no-shell)',verified:true,unattended:true,input:'none',output:'json-v1',date:'today'},
  complete:{name:'complete',verified:true,unattended:true,input:'none',output:'none',date:'today'},
  history:{name:'history',verified:true,unattended:true,input:'none',output:'csv-v1',date:'today',columns:{day:'Date',status:'Status',task_id:'ID'},statuses:{Done:'complete',Missed:'missed',Skipped:'skipped',Partial:'partial'}}
}});
function fixture({readStatus,writeError,readbackError,taskOverride,outputDay,historyCSV} = {}) {
  const b = binding(); const calls=[]; let done=false, reads=0;
  const runner=async(file,args,options)=>{
    calls.push({file,args:[...args],options});
    assert.equal(file,'/usr/bin/shortcuts');assert.equal(options.shell,undefined);
    if(args[0] === 'list') return {stdout:'one\ntwo\n'};
    const name=args[1];
    if(name === b.shortcuts.complete.name) { done=true; if(writeError)throw writeError; return {stdout:''}; }
    const out=args[args.indexOf('-o')+1];
    if(name === b.shortcuts.history.name) await writeFile(out,historyCSV ?? 'ID,Date,Status\r\nreal-test-id,2026-10-30,Done\r\n');
    else {
      reads++;
      if(done && readbackError) throw readbackError;
      await writeFile(out,JSON.stringify({day:outputDay ?? day,status:readStatus ?? (done ? 'complete':'incomplete'),task:{...b.target,timezone:b.timezone,day_start:b.day_start,...taskOverride}}));
    }
    return {stdout:''};
  };
  return {b,calls,adapter:new StreaksAdapter({runner,clock:()=>now}),getReads:()=>reads};
}

test('capabilities are closed until each protocol and unattended run is verified',()=>{
  const adapter=new StreaksAdapter();assert.equal(adapter.capabilities().complete,false);
  const b=binding();assert.equal(adapter.capabilities(b).complete,true);
  b.shortcuts.read.verified=false;assert.equal(adapter.capabilities(b).complete,false);
  b.shortcuts.read.verified=true;b.target.kind='negative';assert.equal(adapter.capabilities(b).read,false);
});
test('habit day uses Shanghai and configured Start of Day across year boundary',()=>{
  assert.equal(habitDay('2026-10-29T19:59:59Z','Asia/Shanghai','04:00'),'2026-10-29');
  assert.equal(habitDay('2026-10-29T20:00:00Z','Asia/Shanghai','04:00'),'2026-10-30');
  assert.equal(habitDay('2026-12-31T17:00:00Z','Asia/Shanghai','04:00'),'2026-12-31');
  assert.throws(()=>habitDay(now,'Asia/Shanghai','25:00'));
});
test('complete reads actual task configuration before write and requires verified readback',async()=>{
  const f=fixture();const result=await f.adapter.complete(f.b,{day});
  assert.equal(result.status,'applied');assert.equal(result.before.status,'incomplete');assert.equal(result.after.status,'complete');
  assert.equal(f.calls.filter(c=>c.args[1] === 'complete').length,1);
  assert.equal(f.calls[0].args[1],'read; $(no-shell)');
  assert.equal(result.after.fingerprint,fingerprintTask(f.b.target,f.b));
});
test('already-complete app observation avoids repeating a completion action',async()=>{
  const f=fixture({readStatus:'complete'});const result=await f.adapter.complete(f.b,{day});
  assert.equal(result.status,'applied');assert.equal(result.already_complete,true);assert.equal(result.dispatched,false);
  assert.equal(f.calls.length,1);
});
test('same target serializes concurrent completion and second request sees current state',async()=>{
  const f=fixture();const [a,b]=await Promise.all([f.adapter.complete(f.b,{day}),f.adapter.complete(f.b,{day})]);
  assert.equal(a.status,'applied');assert.equal(b.status,'applied');assert.equal(f.calls.filter(c=>c.args[1] === 'complete').length,1);
});
test('replay for old habit day cannot be silently applied today',async()=>{
  const f=fixture();const result=await f.adapter.complete(f.b,{day:'2026-10-29'});
  assert.equal(result.status,'failed');assert.equal(result.dispatched,false);assert.equal(f.calls.length,0);
});
test('task ID or changed configuration blocks write',async()=>{
  for(const taskOverride of [{task_id:'another-real-id'},{name:'read a chapter'},{target:2}]) {
    const f=fixture({taskOverride});const result=await f.adapter.complete(f.b,{day});
    assert.equal(result.status,'failed');assert.equal(result.dispatched,false);assert.equal(f.calls.length,1);
  }
});
test('wrong observed date is not evidence and cannot authorize a write',async()=>{
  const f=fixture({outputDay:'2026-10-29'});const result=await f.adapter.complete(f.b,{day});
  assert.equal(result.status,'failed');assert.equal(result.dispatched,false);
});
test('paused, archived and unknown app states never imply incomplete',async()=>{
  for(const readStatus of ['paused','archived','unknown']) {
    const f=fixture({readStatus});const result=await f.adapter.complete(f.b,{day});
    assert.equal(result.status,'failed');assert.equal(result.dispatched,false);assert.equal(f.calls.length,1);
  }
});
test('nonzero or timeout after dispatch is unknown and never blindly retried',async()=>{
  const f=fixture({writeError:Object.assign(new Error('timeout'),{code:'ETIMEDOUT'})});const result=await f.adapter.complete(f.b,{day});
  assert.equal(result.status,'unknown');assert.equal(result.dispatched,true);assert.equal(result.error.code,'ETIMEDOUT');
  assert.equal(f.calls.filter(c=>c.args[1] === 'complete').length,1);
});
test('unavailable or still-incomplete readback is unknown, not proof of missed behavior',async()=>{
  const f=fixture({readbackError:new Error('iCloud not available')});
  assert.equal((await f.adapter.complete(f.b,{day})).status,'unknown');
  const g=fixture();let readCalls=0;
  const original=g.adapter.runner;
  g.adapter.runner=async(file,args,options)=>{
    const result=await original(file,args,options);
    if(args[1] === g.b.shortcuts.read.name && ++readCalls === 2) await writeFile(args[args.indexOf('-o')+1],JSON.stringify({day,status:'incomplete',task:{...g.b.target,timezone:g.b.timezone,day_start:g.b.day_start}}));
    return result;
  };
  assert.equal((await g.adapter.complete(g.b,{day})).status,'unknown');
});
test('invalid JSON readback cannot claim a successful completion',async()=>{
  const f=fixture();const original=f.adapter.runner;let count=0;
  f.adapter.runner=async(file,args,options)=>{const result=await original(file,args,options);if(args[1] === f.b.shortcuts.read.name && ++count===2)await writeFile(args[args.indexOf('-o')+1],'not json');return result;};
  const result=await f.adapter.complete(f.b,{day});assert.equal(result.status,'unknown');assert.equal(result.dispatched,true);
});
test('JSON input is opt-in and uses a private file; none protocol sends no input argument',async()=>{
  const f=fixture();await f.adapter.read(f.b,{day});assert.equal(f.calls[0].args.includes('-i'),false);
  f.b.shortcuts.read.input='json-v1';f.b.shortcuts.read.date='input';let payload;
  const original=f.adapter.runner;f.adapter.runner=async(file,args,options)=>{payload=JSON.parse(await readFile(args[args.indexOf('-i')+1],'utf8'));return original(file,args,options);};
  await f.adapter.read(f.b,{day});assert.deepEqual(payload,{version:1,action:'read',day,task_id:'real-test-id'});
  const args=f.calls.at(-1).args;
  assert.equal(args[args.indexOf('-i')+1].endsWith('.txt'),true);
  assert.equal(args[args.indexOf('-o')+1].endsWith('.json'),false);
});
test('formal CSV history filters fixed task/date and preserves skipped and partial',async()=>{
  const f=fixture({historyCSV:'ID,Date,Status\r\nother,2026-10-30,Done\r\nreal-test-id,2026-10-28,Done\r\nreal-test-id,2026-10-29,Skipped\r\nreal-test-id,2026-10-30,Partial\r\n'});
  const history=await f.adapter.history(f.b,{start:'2026-10-29',end:day});
  assert.deepEqual(history.records.map(r=>[r.day,r.status]),[['2026-10-29','skipped'],[day,'partial']]);
});
test('CSV rows with duplicate task/date or unrecognized status remain invalid, never guessed',async()=>{
  for(const historyCSV of ['ID,Date,Status\nreal-test-id,2026-10-30,Done\nreal-test-id,2026-10-30,Done\n','ID,Date,Status\nreal-test-id,2026-10-30,whatever\n']) {
    const f=fixture({historyCSV});await assert.rejects(f.adapter.history(f.b,{start:day,end:day}));
  }
});
test('CSV parsing handles quoted commas, escaped quotes, multiline cells and BOM',()=>{
  assert.deepEqual(parseCSV('\uFEFFName,Note\r\n"a,b","line 1\nline ""2"""\r\n'),[['Name','Note'],['a,b','line 1\nline "2"']]);
  assert.throws(()=>parseCSV('A,A\n1,2'));
  assert.throws(()=>parseCSV('A\n"unterminated'));
  assert.throws(()=>parseCSV('A\n"quoted"junk'));
});
test('probe failure is explicit; shortcut names do not mark Streaks capabilities verified',async()=>{
  const f=fixture();const result=await f.adapter.probe();assert.deepEqual(result.shortcuts,['one','two']);
  assert.equal(f.adapter.capabilities().read,false);
  const unavailable=new StreaksAdapter({runner:async()=>{throw new Error('Couldn’t communicate with a helper application.');}});
  assert.equal((await unavailable.probe()).available,false);
});
