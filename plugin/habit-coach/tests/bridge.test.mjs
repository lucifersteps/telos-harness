import test from 'node:test';
import assert from 'node:assert/strict';
import {readdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createConversationCapabilities} from '../integrations/telos/conversation-capabilities.mjs';

const hash='a'.repeat(64);
function fixture() {
  const records=[];let written=0;
  const native={
    async catalog(){return structuredClone(records);},
    async create(sessionId,request){const record={...request,id:`schedule-${++written}`,scheduledAt:request.at,sessionId,status:'active'};records.push(record);return record;},
    async delete({sessionId,id}){const at=records.findIndex(row=>row.id===id&&row.sessionId===sessionId);if(at<0)return {deleted:false};records.splice(at,1);return {deleted:true};}
  };
  const bridge=createConversationCapabilities({schedule:()=>native});
  const agent={session:{id:'chat-1'},sent:[],followup(message){this.sent.push(message);}};
  bridge.bindAgent(agent,`/application/users/${hash}`);
  bridge.observeInputs(agent,[{id:'human-event',source:{kind:'user'}}]);
  const exec={agent};
  const request={feature_id:'test-feature',event_id:'logical-1',habit_id:'habit-1',plan_version:1,due_at:'2030-01-01T00:00:00.000Z',reason:'agreed review'};
  return {bridge,agent,exec,request,native,records,writes:()=>written};
}
function machine(id,taskId){return {id,source:{kind:'schedule'},content:[{type:'text',text:`[SCHEDULE REMINDER]\nschedule_id_json: ${JSON.stringify(taskId)}`} ]};}

test('owner is host-bound across sessions; model arguments cannot select owner or recipient',async()=>{
  const f=fixture();f.bridge.registerFeature('test-feature',{checkFollowup:async()=>true});
  const owner=f.bridge.resolveOwner(f.exec);
  assert.equal(owner.owner_key,`telos:${hash}`);assert.equal(owner.source_event_id,'human-event');
  assert.throws(()=>f.bridge.resolveOwner({agent:{session:{id:'chat-1'}}}),/trusted/);
  const other={session:{id:'chat-2'}};f.bridge.bindAgent(other,`/application/users/${hash}`);
  f.bridge.observeInputs(other,[{id:'other',source:{kind:'user'}}]);
  assert.equal(f.bridge.resolveOwner({agent:other}).owner_key,owner.owner_key);
  await f.bridge.scheduleFollowup({...f.request,owner_key:'attacker',session_id:'other'},f.exec);
  assert.equal(f.records[0].sessionId,'chat-1');
  assert.match(f.records[0].prompt,new RegExp(`telos:${hash}`));
});
test('duplicate create or lost receipt recovers original native task, including inactive task',async()=>{
  const f=fixture();f.bridge.registerFeature('test-feature',{checkFollowup:async()=>true});
  const results=await Promise.all([f.bridge.scheduleFollowup(f.request,f.exec),f.bridge.scheduleFollowup(f.request,f.exec)]);
  assert.equal(f.writes(),1);assert.equal(results[0].task_id,results[1].task_id);
  f.records[0].status='inactive';
  assert.equal((await f.bridge.scheduleFollowup(f.request,f.exec)).recovered,true);
  await assert.rejects(f.bridge.scheduleFollowup({...f.request,plan_version:2},f.exec),/different parameters/);
  assert.equal(f.writes(),1);
});
test('machine event is never a follow-up agreement',async()=>{
  const f=fixture();f.bridge.registerFeature('test-feature',{checkFollowup:async()=>true});
  f.bridge.observeInputs(f.agent,[{id:'timer',source:{kind:'schedule'}}]);
  assert.equal(f.bridge.resolveOwner(f.exec).input_kind,'machine');
  await assert.rejects(f.bridge.scheduleFollowup(f.request,f.exec),/human input/);
});
test('cancellation checks feature, owner and original conversation',async()=>{
  const f=fixture();f.bridge.registerFeature('test-feature',{checkFollowup:async()=>true});
  const handle=await f.bridge.scheduleFollowup(f.request,f.exec);
  await assert.rejects(f.bridge.cancelFollowup({...handle,session_id:'wrong'},f.exec),/another conversation/);
  await assert.rejects(f.bridge.cancelFollowup({...handle,feature_id:'wrong'},f.exec),/ownership/);
  assert.equal((await f.bridge.cancelFollowup(handle,f.exec)).deleted,true);
  assert.equal(f.records.length,0);
});
test('disabled/paused/revised feature is suppressed before native agent.followup, ordinary tasks pass',async()=>{
  const f=fixture();let eligible=true;
  const dispose=f.bridge.registerFeature('test-feature',{checkFollowup:async({request,owner,task_id})=>{
    assert.equal(request.habit_id,'habit-1');assert.equal(owner.input_kind,'machine');assert.equal(task_id,'schedule-1');return eligible;
  }});
  const handle=await f.bridge.scheduleFollowup(f.request,f.exec);
  let flushes=0;const gate=f.bridge.deliveryGate({async flush(){flushes++;return true;}}),proxy=gate.agent(f.agent);
  proxy.followup(machine('machine-1',handle.task_id));assert.equal(f.agent.sent.length,0);
  assert.equal(await gate.sessions.flush(f.agent.session),true);assert.equal(f.agent.sent.length,1);
  eligible=false;proxy.followup(machine('machine-2',handle.task_id));await gate.sessions.flush(f.agent.session);
  assert.equal(f.agent.sent.length,1);
  eligible=true;dispose();proxy.followup(machine('machine-3',handle.task_id));await gate.sessions.flush(f.agent.session);
  assert.equal(f.agent.sent.length,1);assert.equal(flushes,3);
  f.records.push({id:'ordinary',sessionId:'chat-1',prompt:'ordinary user reminder',status:'active'});
  proxy.followup(machine('machine-4','ordinary'));await gate.sessions.flush(f.agent.session);
  assert.equal(f.agent.sent.length,2);
});
test('already queued follow-up is rechecked before model execution',async()=>{
  const f=fixture();const dispose=f.bridge.registerFeature('test-feature',{checkFollowup:async()=>true});
  const handle=await f.bridge.scheduleFollowup(f.request,f.exec),input=machine('queued',handle.task_id);
  await f.bridge.assertInputs(f.agent,[input]);dispose();
  await assert.rejects(f.bridge.assertInputs(f.agent,[input]),/suppressed before model/);
});
test('feature startup and disposal administration is confined to registered feature tasks',async()=>{
  const f=fixture();const dispose=f.bridge.registerFeature('test-feature',{checkFollowup:async()=>true});
  f.bridge.registerFeature('other-feature',{checkFollowup:async()=>true});
  const own=await f.bridge.scheduleFollowup(f.request,f.exec);
  const other=await f.bridge.scheduleFollowup({...f.request,feature_id:'other-feature'},f.exec);
  assert.equal((await f.bridge.listFeatureFollowups('test-feature')).length,1);
  await assert.rejects(f.bridge.cancelFeatureFollowup('test-feature',other.task_id),/ownership/);
  assert.equal((await f.bridge.cancelFeatureFollowup('test-feature',own.task_id)).deleted,true);
  assert.equal(f.records.length,1);
  dispose();await assert.rejects(f.bridge.listFeatureFollowups('test-feature'),/disabled/);
});
test('ordinary schedule editing cannot strip feature admission metadata',async()=>{
  const f=fixture();f.bridge.registerFeature('test-feature',{checkFollowup:async()=>true});
  const task=await f.bridge.scheduleFollowup(f.request,f.exec);
  await assert.rejects(f.bridge.assertTaskEditable('chat-1',task.task_id),/Feature-owned/);
  await f.bridge.assertTaskEditable('unrelated-chat',task.task_id);
  f.records.push({id:'ordinary',sessionId:'chat-1',prompt:'ordinary reminder'});
  await f.bridge.assertTaskEditable('chat-1','ordinary');
});
test('startup reconciliation waits for native scheduler readiness and failure rejects waiters',async()=>{
  let native;
  const bridge=createConversationCapabilities({schedule:()=>native});
  bridge.registerFeature('feature',{checkFollowup:async()=>true});
  let settled=false;const read=bridge.listFeatureFollowups('feature').then(rows=>{settled=true;return rows;});
  await Promise.resolve();assert.equal(settled,false);
  native={async catalog(){return [];}};bridge.setScheduleReady(native);
  assert.deepEqual(await read,[]);
  const failed=createConversationCapabilities({schedule:()=>undefined});
  failed.registerFeature('feature',{checkFollowup:async()=>true});
  const wait=failed.listFeatureFollowups('feature');failed.setScheduleFailed(new Error('Host startup failed'));
  await assert.rejects(wait,/Host startup failed/);
});

// Exercise the real locally installed v0.2.1-rc.2 ScheduleRuntime, with isolated
// in-memory storage and fake agents. No model, WeChat or live scheduler runs.
async function nativeRuntime() {
  if(process.env.DSH_NATIVE_SCHEDULE_RUNTIME)return import(pathToFileURL(process.env.DSH_NATIVE_SCHEDULE_RUNTIME));
  const pnpm=resolve(import.meta.dirname,'../../harness-native/native-runtime/node_modules/.pnpm');
  try {
    const packageName=(await readdir(pnpm)).find(name=>name.startsWith('@deepseek-ai+dsh-schedule@'));
    if(packageName)return import(pathToFileURL(resolve(pnpm,packageName,'node_modules/@deepseek-ai/dsh-schedule/lib/types/runtime.js')));
  }catch{}
  return null;
}
test('real DSH ScheduleRuntime consumes disabled feature without enqueuing a model turn',async t=>{
  const runtimeModule=await nativeRuntime();if(!runtimeModule)return t.skip('Native DSH schedule runtime unavailable');
  const f=fixture();const dispose=f.bridge.registerFeature('test-feature',{checkFollowup:async()=>true});
  const handle=await f.bridge.scheduleFollowup(f.request,f.exec);dispose();
  const tasks=[{sessionId:'chat-1',record:{id:handle.task_id,title:'test',prompt:f.records[0].prompt,kind:'at',createdAt:'2020-01-01T00:00:00.000Z',scheduledAt:'2020-01-02T00:00:00.000Z'},status:'active',deliveryHistory:{records:[],earlierRecordsUnavailable:false}}];
  const gate=f.bridge.deliveryGate({async flush(){return true;}}),warnings=[];
  const ctx={agents:{withoutInitiator:fn=>fn()},sessionController:{async resolveAgent(){return {agent:gate.agent(f.agent)};}},sessions:gate.sessions,logger:{warn:value=>warnings.push(value)}};
  const runtime=new runtimeModule.ScheduleRuntime(ctx,()=>tasks,fn=>fn(),async task=>{tasks[0]=task;},{days:30,records:200});
  await runtime.drive();await runtime.dispose();
  assert.deepEqual(warnings,[]);assert.equal(tasks[0].status,'inactive');assert.equal(f.agent.sent.length,0);
});
