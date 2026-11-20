import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFile,readFile} from 'node:fs/promises';
import {Repository} from '../storage/repository.mjs';
import {HabitService} from '../core/service.mjs';
import {StreaksAdapter} from '../adapters/streaks/index.mjs';
import {validateCompletionConfig} from '../core/completion-binding.mjs';
const now=new Date('2026-11-02T04:00:00Z');
const config={version:1,shortcuts:{read:{name:'verified-read',input:'json-v1',output:'json-v1',date:'today',verified:true,unattended:true},complete:{name:'verified-complete',input:'json-v1',output:'none',date:'today',verified:true,unattended:true}}};
function fixture(t) {
  const repository=new Repository({path:':memory:',now:()=>now});t.after(()=>repository.close());repository.claimOwner('owner');
  let done=false,override={};const writes=[];
  const adapter=new StreaksAdapter({clock:()=>now,runner:async(_file,args)=>{
    const request=JSON.parse(await readFile(args[args.indexOf('-i')+1]));assert.equal(request.task_id,'real-id');
    if(args[1]==='verified-complete'){writes.push(request);done=true;return;}
    await writeFile(args[args.indexOf('-o')+1],JSON.stringify({day:'2026-11-02',status:done?'complete':'incomplete',task:{task_id:'real-id',name:'test',kind:'positive',frequency:'daily',target:1,timezone:'Asia/Shanghai',day_start:'04:00',...override}}));
  }});
  const service=new HabitService({repository,adapter,management:{capabilities:()=>({inspect:true})},completionConfig:config,now:()=>now});
  const owner=id=>({owner_key:'owner',source_event_id:id,session_id:'chat',input_kind:'human'});
  service.setup(owner('setup'),{name:'test',answers:{day_start:'04:00',day_start_confirmed:true}});
  repository.setManagementBinding('owner',repository.current('owner').habit_id,{task_id:'real-id',name:'test',schedule:{kind:'daily'},kind:'positive',target:1});
  service.plan(owner('plan'),{accepted:true,plan:{direction:'test',minimum_action:'one',completion_criteria:'one',cue:'now',frequency:'daily'}});
  return {repository,service,owner,writes,override:value=>{override=value;}};
}
test('verified completion binding is read-only, preserves management identity and then permits one checked completion',async t=>{
  const f=fixture(t);
  assert.equal((await f.service.streaks(f.owner('bind'),{action:'bind_completion'})).completion_verified,true);
  assert.equal(f.writes.length,0);assert.equal(f.repository.current('owner').management_binding.task_id,'real-id');
  const version=f.repository.current('owner').binding_version;
  assert.equal((await f.service.streaks(f.owner('bind'),{action:'bind_completion'})).replayed,true);
  assert.equal(f.repository.current('owner').binding_version,version);
  assert.equal((await f.service.record(f.owner('complete'),{action:'complete'})).app_updated,true);
  await f.service.record(f.owner('complete'),{action:'complete'});assert.equal(f.writes.length,1);
});
test('wrong actual task identity prevents completion binding',async t=>{
  const f=fixture(t);f.override({task_id:'other'});
  await assert.rejects(f.service.streaks(f.owner('bind'),{action:'bind_completion'}),/another Streaks task/);
  assert.equal(f.repository.current('owner').provider_binding,null);assert.equal(f.writes.length,0);
});
test('unknown day start, non-daily schedule and unverified bridge keep completion unavailable',async t=>{
  const f=fixture(t);
  f.service.setup(f.owner('day'),{answers:{day_start_confirmed:false}});
  assert.equal((await f.service.streaks(f.owner('bind'),{action:'bind_completion'})).error,'STREAKS_DAY_START_NOT_CONFIRMED');
  f.service.setup(f.owner('day2'),{answers:{day_start_confirmed:true}});
  f.service.completionConfig.shortcuts.complete.verified=false;
  assert.equal((await f.service.streaks(f.owner('bind2'),{action:'bind_completion'})).error,'COMPLETE_CAPABILITY_NOT_VERIFIED');
  const h=f.repository.current('owner');
  f.repository.setManagementBinding('owner',h.habit_id,{...h.management_binding,schedule:{kind:'weekdays',days:[1,3,5]}});
  assert.equal((await f.service.streaks(f.owner('bind3'),{action:'bind_completion'})).error,'STREAKS_COMPLETION_SCHEDULE_NOT_VERIFIED');
  assert.equal(f.writes.length,0);
});
test('shared completion configuration requires ID-aware JSON input and today-only protocol',()=>{
  for(const patch of [{input:'none'},{date:'input'},{output:'none'},{name:'-bad'}])assert.throws(()=>validateCompletionConfig({...config,shortcuts:{...config.shortcuts,read:{...config.shortcuts.read,...patch}}}),/INVALID_COMPLETION/);
});
