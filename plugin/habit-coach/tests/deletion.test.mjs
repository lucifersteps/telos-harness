import test from 'node:test';
import assert from 'node:assert/strict';
import {Repository} from '../storage/repository.mjs';
import {HabitService} from '../core/service.mjs';
const daily={kind:'daily'};
function fixture(t) {
  let clock=new Date('2026-11-02T04:00:00Z');
  const repository=new Repository({path:':memory:',now:()=>clock});t.after(()=>repository.close());repository.claimOwner('owner');
  const tasks=[{task_id:'real-id',name:'test',schedule:daily,kind:'positive',target:1}],writes=[];
  const management={capabilities:()=>({inspect:true,create:true,update:true,delete:true,schedules:['daily','weekdays']}),
    inspect:async q=>structuredClone(tasks.filter(task=>!q.task_id||task.task_id===q.task_id)),
    exists:async id=>tasks.some(task=>task.task_id===id),
    write:async(action,request)=>{writes.push({action,request});tasks.splice(0);return {task_id:request.task_id,deleted:true};}};
  const service=new HabitService({repository,management,adapter:{capabilities:()=>({complete:true})},now:()=>clock});
  const owner=(id,input_kind='human')=>({owner_key:'owner',session_id:'chat',source_event_id:id,input_kind});
  service.setup(owner('setup'),{name:'test'});
  repository.setManagementBinding('owner',repository.current('owner').habit_id,tasks[0]);
  return {repository,service,management,tasks,writes,owner,advance:()=>{clock=new Date(clock.getTime()+11*60*1000);}};
}
test('delete previews exact target, requires a later human confirmation, verifies absence and preserves local history',async t=>{
  const f=fixture(t),preview=await f.service.streaks(f.owner('request'),{action:'prepare_delete'});
  assert.equal(preview.requires_confirmation,true);assert.equal(preview.confirmation.task_id,'real-id');assert.equal(f.writes.length,0);
  const args={action:'delete',operation_id:preview.operation.operation_id};
  await assert.rejects(f.service.streaks(f.owner('request'),args),/NEW_HUMAN_CONFIRMATION/);
  await assert.rejects(f.service.streaks(f.owner('timer','machine'),args),/HUMAN_INPUT_REQUIRED/);
  assert.equal((await f.service.streaks(f.owner('confirm'),args)).ok,true);
  assert.equal((await f.service.streaks(f.owner('again'),args)).replayed,true);assert.equal(f.writes.length,1);
  const habit=f.repository.current('owner');assert.equal(habit.management_binding,null);assert.equal(habit.lifecycle,'paused');
  assert.ok(f.repository.events('owner',habit.habit_id,100).length>0);
});
test('reconcile and replay of a preview never execute deletion',async t=>{
  const f=fixture(t),a=await f.service.streaks(f.owner('request'),{action:'prepare_delete'});
  const b=await f.service.streaks(f.owner('request'),{action:'prepare_delete'});
  assert.equal(a.operation.operation_id,b.operation.operation_id);
  const r=await f.service.streaks(f.owner('read'),{action:'reconcile',operation_id:a.operation.operation_id});
  assert.equal(r.requires_confirmation,true);assert.equal(f.writes.length,0);
});
test('cancelled and expired deletion previews cannot dispatch',async t=>{
  const f=fixture(t),a=await f.service.streaks(f.owner('request'),{action:'prepare_delete'});
  await f.service.streaks(f.owner('cancel'),{action:'cancel_delete',operation_id:a.operation.operation_id});
  assert.equal((await f.service.streaks(f.owner('confirm'),{action:'delete',operation_id:a.operation.operation_id})).ok,false);
  const b=await f.service.streaks(f.owner('new-request'),{action:'prepare_delete'});f.advance();
  const r=await f.service.streaks(f.owner('late-confirm'),{action:'delete',operation_id:b.operation.operation_id});
  assert.equal(r.operation.error,'DELETE_CONFIRMATION_EXPIRED');assert.equal(f.writes.length,0);
});
test('outside changes and rebindings invalidate a deletion preview',async t=>{
  const f=fixture(t),a=await f.service.streaks(f.owner('request'),{action:'prepare_delete'});
  f.tasks[0].name='renamed outside';
  const r=await f.service.streaks(f.owner('confirm'),{action:'delete',operation_id:a.operation.operation_id});
  assert.equal(r.operation.error,'DELETE_TARGET_CHANGED_EXTERNALLY');assert.equal(f.writes.length,0);
});
test('delete timeout after dispatch is not retried even when the target is absent',async t=>{
  const f=fixture(t),write=f.management.write;f.management.write=async(...args)=>{await write(...args);throw new Error('lost receipt');};
  const a=await f.service.streaks(f.owner('request'),{action:'prepare_delete'});
  const args={action:'delete',operation_id:a.operation.operation_id};
  assert.equal((await f.service.streaks(f.owner('confirm'),args)).operation.status,'unknown');
  const r=await f.service.streaks(f.owner('retry'),args);
  assert.equal(r.target_absent,true);assert.equal(r.app_updated,false);assert.equal(f.writes.length,1);
});
test('a delete receipt without observed absence is unknown and blocks subsequent writes',async t=>{
  const f=fixture(t);f.management.exists=async()=>true;
  const a=await f.service.streaks(f.owner('request'),{action:'prepare_delete'});
  const r=await f.service.streaks(f.owner('confirm'),{action:'delete',operation_id:a.operation.operation_id});
  assert.equal(r.operation.status,'unknown');
  assert.equal((await f.service.streaks(f.owner('create'),{action:'create',schedule:daily})).error,'UNRESOLVED_STREAKS_OPERATION');
  assert.equal((await f.service.record(f.owner('complete'),{action:'complete'})).error,'UNRESOLVED_STREAKS_OPERATION');
  assert.equal(f.writes.length,1);
});
test('no delete capability means no preview or operation is prepared',async t=>{
  const f=fixture(t);f.management.capabilities=()=>({inspect:true,delete:false});
  const r=await f.service.streaks(f.owner('request'),{action:'prepare_delete'});
  assert.equal(r.error,'STREAKS_DELETE_NOT_VERIFIED');assert.equal(f.repository.listOperations('owner',f.repository.current('owner').habit_id).length,0);
});
