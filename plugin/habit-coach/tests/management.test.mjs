import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Repository} from '../storage/repository.mjs';
import {HabitService} from '../core/service.mjs';
import {StreaksManagementAdapter} from '../adapters/streaks/management.mjs';
import {normalizeSchedule,sameSchedule} from '../core/schedule.mjs';

const daily={kind:'daily'};
const weekdays={kind:'weekdays',days:[1,3,5]};
function fixture(path=':memory:') {
  const repository=new Repository({path});repository.claimOwner('owner');
  const tasks=[],writes=[];
  const management={capabilities:()=>({inspect:true,create:true,update:true,schedules:['daily','weekdays','weekly_days','every_n_days','month_days']}),
    async inspect(q){return structuredClone(tasks.filter(t=>(!q.task_id||q.task_id===t.task_id)&&(!q.name||q.name===t.name)));},
    async write(action,r){writes.push(structuredClone(r));const task={task_id:r.task_id??'real-id',name:r.name,schedule:r.schedule,kind:'positive',target:1,creation_key:r.request_id};if(action==='update')tasks.splice(0,tasks.length);tasks.push(task);return {task_id:task.task_id};}};
  const service=new HabitService({repository,management,adapter:{capabilities:()=>({})}});
  const owner=(id,kind='user')=>({owner_key:'owner',session_id:'chat',source_event_id:id,input_kind:kind});
  service.setup(owner('wish'),{name:'冥想手记'});
  return {repository,service,management,tasks,writes,owner};
}
test('recurrence preserves weekday vs weekly count, validates anchors and rejects ambiguous fields',()=>{
  assert.deepEqual(normalizeSchedule({kind:'weekdays',days:[5,1,3]}),weekdays);
  assert.equal(sameSchedule(weekdays,{kind:'weekly_days',count:3}),false);
  for(const s of [{kind:'weekdays',days:[1,1]},{kind:'daily',count:2},{kind:'every_n_days',interval:3},{kind:'every_n_days',interval:3,start_date:'2026-02-30'},{kind:'weekly_days',count:8}])assert.throws(()=>normalizeSchedule(s));
});
test('non-daily coaching is accepted without claiming an App change',t=>{
  const f=fixture();t.after(()=>f.repository.close());
  const r=f.service.plan(f.owner('agree'),{accepted:true,plan:{direction:'记录体验',minimum_action:'一句',completion_criteria:'一句即可',cue:'冥想后',frequency:'每周一三五',environment:'无需额外准备'}});
  assert.equal(r.ok,true);assert.equal(r.app_updated,false);assert.equal(f.writes.length,0);
});
test('create, independent readback, auto-link and duplicate delivery dispatch exactly once',async t=>{
  const f=fixture();t.after(()=>f.repository.close());
  const r=await f.service.streaks(f.owner('create'),{action:'create',schedule:weekdays});
  assert.equal(r.ok,true);assert.equal(r.bound,true);assert.equal(r.completion_verified,false);
  assert.equal(f.repository.current('owner').management_binding.task_id,'real-id');
  const replay=await f.service.streaks(f.owner('create'),{action:'create',schedule:weekdays});
  assert.equal(replay.replayed,true);assert.equal(f.writes.length,1);
  await assert.rejects(f.service.streaks(f.owner('create'),{action:'create',schedule:daily}),/SOURCE_EVENT_REQUEST_CONFLICT/);
  await assert.rejects(f.service.streaks(f.owner('other'),{action:'create',schedule:daily}),/ALREADY_BOUND/);
});
test('same-name existing task prevents new creation without silently binding it',async t=>{
  const f=fixture();t.after(()=>f.repository.close());f.tasks.push({task_id:'existing',name:'冥想手记',schedule:daily,kind:'positive',target:1});
  const r=await f.service.streaks(f.owner('create'),{action:'create',schedule:daily});
  assert.equal(r.error,'STREAKS_TASK_ALREADY_EXISTS');assert.equal(f.writes.length,0);assert.equal(f.repository.current('owner').management_binding,undefined);
});
test('receipt with wrong recurrence does not report success; next message cannot blindly retry',async t=>{
  const f=fixture();t.after(()=>f.repository.close());
  const write=f.management.write;f.management.write=async(a,r)=>{const receipt=await write(a,r);f.tasks[0].schedule=daily;return receipt;};
  const r=await f.service.streaks(f.owner('create'),{action:'create',schedule:weekdays});
  assert.equal(r.operation.status,'unknown');assert.equal(r.app_updated,false);
  const second=await f.service.streaks(f.owner('again'),{action:'create',schedule:weekdays});
  assert.equal(second.error,'UNRESOLVED_STREAKS_OPERATION');assert.equal(f.writes.length,1);
  f.tasks[0].schedule=weekdays;
  const reconciled=await f.service.streaks(f.owner('verify'),{action:'reconcile',operation_id:r.operation.operation_id});
  assert.equal(reconciled.ok,true);assert.equal(f.writes.length,1);
});
test('lost receipt after creating can reconcile only a matching creation marker',async t=>{
  const f=fixture();t.after(()=>f.repository.close());const write=f.management.write;
  f.management.write=async(a,r)=>{await write(a,r);throw new Error('timeout after dispatch');};
  const r=await f.service.streaks(f.owner('create'),{action:'create',schedule:daily});
  assert.equal(r.operation.status,'unknown');delete f.tasks[0].creation_key;
  assert.equal((await f.service.streaks(f.owner('read'),{action:'reconcile',operation_id:r.operation.operation_id})).ok,false);
  f.tasks[0].creation_key=r.operation.operation_id;
  assert.equal((await f.service.streaks(f.owner('read2'),{action:'reconcile',operation_id:r.operation.operation_id})).ok,true);
  assert.equal(f.writes.length,1);
});
test('update pins real identity, detects outside changes and invalidates completion binding',async t=>{
  const f=fixture();t.after(()=>f.repository.close());await f.service.streaks(f.owner('create'),{action:'create',schedule:daily});
  f.tasks[0].name='外部重命名';
  assert.equal((await f.service.streaks(f.owner('update'),{action:'update',schedule:weekdays})).error,'STREAKS_TASK_CHANGED_EXTERNALLY');
  assert.equal(f.writes.length,1);f.tasks[0].name='冥想手记';
  const r=await f.service.streaks(f.owner('update2'),{action:'update',schedule:weekdays});
  assert.equal(r.ok,true);assert.equal(f.writes[1].task_id,'real-id');assert.equal(f.repository.current('owner').provider_binding,null);
});
test('machine events, unsupported schedules and another owner cannot write',async t=>{
  const f=fixture();t.after(()=>f.repository.close());
  await assert.rejects(f.service.streaks(f.owner('robot','machine'),{action:'create',schedule:daily}),/HUMAN_INPUT_REQUIRED/);
  await assert.rejects(f.service.streaks({...f.owner('stranger'),owner_key:'other'},{action:'create',schedule:daily}),/OWNER_NOT_AUTHORIZED/);
  f.management.capabilities=()=>({inspect:true,create:true,update:true,schedules:['daily']});
  assert.equal((await f.service.streaks(f.owner('weekly'),{action:'create',schedule:weekdays})).error,'STREAKS_SCHEDULE_OR_ACTION_NOT_VERIFIED');assert.equal(f.writes.length,0);
});
test('uncertain operation survives restart and is not recreated from another message',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'streaks-management-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));const path=join(dir,'state.sqlite');
  const f=fixture(path);f.management.write=async()=>{throw new Error('timeout');};
  const r=await f.service.streaks(f.owner('create'),{action:'create',schedule:daily});f.repository.close();
  const g=fixture(path);t.after(()=>g.repository.close());
  const retry=await g.service.streaks(g.owner('retry'),{action:'create',schedule:daily});
  assert.equal(retry.operation.operation_id,r.operation.operation_id);assert.equal(g.writes.length,0);
});
test('transport uses only trusted shortcut names, validates actual task payload and cleans files',async()=>{
  const specs=Object.fromEntries(['inspect','create','update'].map(a=>[a,{name:`Verified-${a}`,verified:true,unattended:true,protocol:'task-management-v1'}]));
  let inputPath;
  const adapter=new StreaksManagementAdapter({config:{version:1,schedules:['daily'],shortcuts:specs},runner:async(cmd,args)=>{
    assert.equal(cmd,'/usr/bin/shortcuts');assert.equal(args[1],'Verified-inspect');inputPath=args[args.indexOf('-i')+1];
    const request=JSON.parse(await readFile(inputPath));assert.equal(request.action,'inspect');assert.equal(request.name,'name; $(unsafe)');
    await writeFile(args[args.indexOf('-o')+1],JSON.stringify({version:1,tasks:[{task_id:'id',name:request.name,kind:'positive',target:1,schedule:daily}]}));
  }});
  assert.equal((await adapter.inspect({name:'name; $(unsafe)'})).length,1);await assert.rejects(readFile(inputPath));
  assert.equal(new StreaksManagementAdapter().capabilities().create,false);
  await assert.rejects(adapter.write('create',{name:'n',schedule:weekdays}),/SCHEDULE_NOT_VERIFIED/);
});

test('parallel creation requests serialize around inspection and cannot create two tasks',async t=>{
  const f=fixture();t.after(()=>f.repository.close());
  const results=await Promise.allSettled(['a','b'].map(id=>f.service.streaks(f.owner(id),{action:'create',schedule:daily})));
  assert.equal(results.filter(r=>r.status==='fulfilled'&&r.value.ok).length,1);assert.equal(f.writes.length,1);
});
test('task change detaches management binding, but old operation keeps its original target',async t=>{
  const f=fixture();t.after(()=>f.repository.close());
  await f.service.streaks(f.owner('create'),{action:'create',schedule:daily});
  f.service.setup(f.owner('different-task'),{answers:{streaks_task_name:'另一个习惯',streaks_task_exists:'yes'}});
  assert.equal(f.repository.current('owner').management_binding,null);
  await assert.rejects(f.service.streaks(f.owner('update'),{action:'update',schedule:weekdays}),/MANAGEMENT_BINDING_REQUIRED/);
  assert.equal(f.writes.length,1);
});
test('rename followed by schedule update preserves the new name',async t=>{
  const f=fixture();t.after(()=>f.repository.close());await f.service.streaks(f.owner('create'),{action:'create',schedule:daily});
  await f.service.streaks(f.owner('rename'),{action:'update',name:'新名字',schedule:daily});
  await f.service.streaks(f.owner('frequency'),{action:'update',schedule:weekdays});
  assert.equal(f.tasks[0].name,'新名字');assert.equal(f.repository.current('owner').name,'新名字');
});
test('pause during dispatched creation can record its outcome without reconnecting a paused habit',async t=>{
  const f=fixture();t.after(()=>f.repository.close());const write=f.management.write;
  f.management.write=async(a,r)=>{const receipt=await write(a,r);f.service.pause(f.owner('pause'));return receipt;};
  const r=await f.service.streaks(f.owner('create'),{action:'create',schedule:daily});
  assert.equal(r.ok,true);assert.equal(r.bound,false);assert.equal(f.repository.current('owner').management_binding,undefined);
});

test('crash before dispatch can be closed without an App write, then a new request can proceed',async t=>{
  const f=fixture();t.after(()=>f.repository.close());const h=f.repository.current('owner');
  const pending=f.repository.prepareOperation('owner',h.habit_id,{source_event_id:'interrupted',action:'streaks_create',params:{name:h.name,schedule:daily}});
  const r=await f.service.streaks(f.owner('reconcile'),{action:'reconcile',operation_id:pending.operation_id});
  assert.equal(r.operation.status,'failed');assert.equal(r.operation.dispatched,false);assert.equal(f.writes.length,0);
  assert.equal((await f.service.streaks(f.owner('new-request'),{action:'create',schedule:daily})).ok,true);
});

test('rename-only and frequency-only updates preserve the other observed field',async t=>{
  const f=fixture();t.after(()=>f.repository.close());await f.service.streaks(f.owner('create'),{action:'create',schedule:weekdays});
  await f.service.streaks(f.owner('rename'),{action:'update',name:'new name'});
  assert.deepEqual(f.writes.at(-1).schedule,weekdays);
  await f.service.streaks(f.owner('daily'),{action:'update',schedule:daily});
  assert.equal(f.writes.at(-1).name,'new name');
  const count=f.writes.length;
  assert.equal((await f.service.streaks(f.owner('rename'),{action:'update',name:'new name'})).replayed,true);
  assert.equal(f.writes.length,count);
  await assert.rejects(f.service.streaks(f.owner('empty'),{action:'update'}),/UPDATE_FIELDS_REQUIRED/);
});
test('binding an existing task checks exact identity and repeated delivery does not change binding version',async t=>{
  const f=fixture();t.after(()=>f.repository.close());f.tasks.push({task_id:'existing',name:'冥想手记',schedule:daily,kind:'positive',target:1});
  await assert.rejects(f.service.streaks(f.owner('wrong'),{action:'bind',task_id:'other'}),/NOT_CONFIRMED/);
  const r=await f.service.streaks(f.owner('bind'),{action:'bind',task_id:'existing'});
  assert.equal(r.bound,true);assert.equal(r.app_updated,false);assert.equal(r.completion_verified,false);assert.equal(f.writes.length,0);
  const version=f.repository.current('owner').binding_version;
  assert.equal((await f.service.streaks(f.owner('bind'),{action:'bind',task_id:'existing'})).replayed,true);
  assert.equal(f.repository.current('owner').binding_version,version);
});

test('bind by user-specified Streaks name requires a unique exact match and retains its real ID',async t=>{
  const f=fixture();t.after(()=>f.repository.close());
  const task={name:'写冥想手记',kind:'positive',target:1,schedule:daily};
  f.tasks.push({...task,task_id:'first'},{...task,task_id:'second'});
  const request={action:'bind',name:task.name};
  assert.equal((await f.service.streaks(f.owner('lookup'),request)).error,'AMBIGUOUS_STREAKS_NAME');
  assert.equal(f.repository.current('owner').management_binding,undefined);
  f.tasks.pop();
  const result=await f.service.streaks(f.owner('unique'),request);
  assert.equal(result.task.task_id,'first');
  assert.equal(f.repository.current('owner').management_binding.selected_existing,true);
  assert.equal(f.writes.length,0);
});
