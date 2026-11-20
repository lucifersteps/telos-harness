import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Repository} from '../storage/repository.mjs';
import {HabitService} from '../core/service.mjs';
import {normalizeSchedule,sameSchedule} from '../core/schedule.mjs';
import {inventory,resolveLabel} from '../adapters/streaks/actions.mjs';
import {inspectBackup,scheduleCode} from '../adapters/streaks/backup.mjs';
import {taskActions} from '../core/task-actions.mjs';

const owner=event=>({owner_key:'owner',session_id:'chat',source_event_id:event,input_kind:'user'});
const weekly={kind:'weekly_times',count:2};
function fixture(t){
 const repository=new Repository({path:':memory:'});repository.claimOwner('owner');t.after(()=>repository.close());
 const tasks=[],writes=[];
 const management={capabilities:()=>({inspect:true,create:true,schedules:['daily']}),
  inspect:async q=>tasks.filter(t=>(!q.name||q.name===t.name)&&(!q.task_id||q.task_id===t.task_id)),
  write:async(a,r)=>{writes.push(r);const task={task_id:`task-${writes.length}`,name:r.name,schedule:r.schedule,creation_key:r.request_id,kind:'positive',target:1};tasks.push(task);return {task_id:task.task_id};}};
 return {repository,service:new HabitService({repository,management,adapter:{capabilities:()=>({})}}),tasks,writes};
}
test('the reported gym request creates an independent local habit and preserves all original rows',t=>{
 const f=fixture(t),r=f.repository;
 const old=f.service.setup(owner('old'),{name:'每天写冥想手记',answers:{day_start:'06:00',day_start_confirmed:true}}).habit;
 f.service.plan(owner('plan'),{habit_id:old.habit_id,plan:{direction:old.name,frequency:'daily',minimum_action:'一句',completion_criteria:'一句',cue:'洗澡后'},accepted:true});
 const before=r.exportData();
 const added=f.service.setup(owner('gym'),{name:'健身',schedule:weekly});
 assert.notEqual(added.habit.habit_id,old.habit_id);assert.deepEqual(added.habit.requested_schedule,weekly);
 assert.equal(added.onboarding.known_plan.frequency,'每周2次');
 for(const [table,rows] of Object.entries(before.tables))assert.deepEqual(r.exportData().tables[table].filter(row=>row.habit_id===old.habit_id),rows.filter(row=>row.habit_id===old.habit_id));
 assert.equal(r.current('owner'),null);assert.equal(f.service.context(owner('read')).habits.length,2);
 const replay=f.service.setup(owner('gym'),{name:'健身',schedule:weekly});assert.equal(replay.replayed,true);assert.equal(r.listHabits('owner').length,2);
 const proposal=f.service.plan(owner('gym-plan'),{habit_id:added.habit.habit_id,plan:{direction:'强健身体'}});
 assert.equal(proposal.revision.plan.frequency,'每周2次');
 assert.throws(()=>f.service.setup(owner('gym'),{name:'健身',schedule:{kind:'daily'}}),/SOURCE_EVENT_REQUEST_CONFLICT/);
});
test('multiple habits require explicit selection for feedback, plans, setup and pause',async t=>{
 const f=fixture(t);for(const name of ['冥想','健身'])f.service.setup(owner(name),{action:'create',name});
 assert.throws(()=>f.service.setup(owner('setup'),{answers:{day_start:'06:00'}}),/AMBIGUOUS_HABIT/);
 assert.throws(()=>f.service.plan(owner('plan'),{plan:{frequency:'daily'}}),/AMBIGUOUS_HABIT/);
 await assert.rejects(f.service.record(owner('feedback'),{feedback:'完成了'}),/AMBIGUOUS_HABIT/);
 assert.throws(()=>f.service.pause(owner('pause'),{}),/AMBIGUOUS_HABIT/);
 const h=f.repository.namedHabit('owner','健身');f.service.plan(owner('gym-plan'),{habit_id:h.habit_id,plan:{frequency:'每周两次'}});
 assert.equal(f.repository.getPlans('owner',f.repository.namedHabit('owner','冥想').habit_id).length,0);
 assert.throws(()=>f.service.setup(owner('rename'),{habit_id:h.habit_id,name:'阅读'}),/EXPLICIT_UPDATE/);
});
test('new App creates and retries cannot overwrite another habit or its binding',async t=>{
 const f=fixture(t);
 const first=await f.service.streaks(owner('first'),{action:'create',name:'冥想',schedule:{kind:'daily'}});
 const before=f.repository.getHabit('owner',first.operation.habit_id);
 const second=await f.service.streaks(owner('second'),{action:'create',name:'健身',schedule:{kind:'daily'}});
 assert.equal(second.app_updated,true);assert.notEqual(second.operation.habit_id,first.operation.habit_id);
 assert.deepEqual(f.repository.getHabit('owner',first.operation.habit_id),before);
 assert.equal((await f.service.streaks(owner('second'),{action:'create',name:'健身',schedule:{kind:'daily'}})).replayed,true);
 assert.equal(f.writes.length,2);
 await assert.rejects(f.service.streaks(owner('wrong'),{action:'create',habit_id:before.habit_id,name:'跑步',schedule:{kind:'daily'}}),/HABIT_NAME_TARGET_MISMATCH/);
 assert.equal(f.writes.length,2);
});
test('weekly times is retained locally and unverified backend creation never falls back to daily',async t=>{
 const f=fixture(t);f.service.setup(owner('old'),{name:'冥想'});
 const r=await f.service.streaks(owner('gym'),{action:'create',name:'健身',schedule:weekly});
 assert.equal(r.app_updated,false);assert.equal(r.local_saved,true);assert.deepEqual(r.requested_schedule,weekly);
 assert.equal(r.error,'STREAKS_SCHEDULE_OR_ACTION_NOT_VERIFIED');assert.equal(f.writes.length,0);
 assert.equal(f.repository.namedHabit('owner','冥想').name,'冥想');
 assert.deepEqual(normalizeSchedule(weekly),weekly);
 assert.equal(sameSchedule(weekly,{kind:'weekly_days',count:2}),false);
 assert.throws(()=>scheduleCode(weekly),/NOT_VERIFIED/);
});
test('same source event cannot create two habits, and machine input cannot create drafts',t=>{
 const f=fixture(t);f.service.setup(owner('one'),{name:'冥想'});
 assert.throws(()=>f.service.setup(owner('one'),{action:'create',name:'健身'}),/SOURCE_EVENT_REQUEST_CONFLICT/);
 assert.throws(()=>f.service.setup({...owner('machine'),input_kind:'machine'},{action:'create',name:'健身'}),/HUMAN_INPUT/);
 assert.equal(f.repository.listHabits('owner').length,1);
});
test('v1 database migration and backups preserve all existing habit payloads',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'habit-v2-'));t.after(()=>rm(dir,{recursive:true,force:true}));const path=join(dir,'db');
 let r=new Repository({path});r.claimOwner('owner');r.createHabit('owner',{name:'冥想'});const snapshot=r.exportData();
 r.db.exec("CREATE UNIQUE INDEX single_primary ON habits(owner_key) WHERE lifecycle!='archived'; PRAGMA user_version=1;");r.close();
 r=new Repository({path});t.after(()=>r.close());assert.deepEqual(r.exportData().tables,snapshot.tables);assert.equal(r.db.prepare('PRAGMA user_version').get().user_version,2);
 r.createHabit('owner',{name:'健身'});assert.equal(r.listHabits('owner').length,2);
 const old=new Repository({path:':memory:'});t.after(()=>old.close());old.importData({...snapshot,schema_version:1});assert.equal(old.current('owner').name,'冥想');
 const restored=new Repository({path:':memory:'});t.after(()=>restored.close());restored.importData(r.exportData());assert.deepEqual(restored.exportData().tables,r.exportData().tables);
});
const id='12345678-1234-1234-1234-123456789012',other='22345678-1234-1234-1234-123456789012';
const ordinary={id,t:'写冥想手记',st:'N',n:false,typ:0,fm:0,fdgd:0,ftpd:1,fdow:127};
const backup={version:2,app:'11.5.2.26183',tasks:[ordinary,{id:other,st:'N'}]};
test('unnamed task cannot poison other inventory or identity readback and is never guessed',()=>{
 const tasks=inventory(backup);assert.equal(tasks.length,2);assert.equal(tasks[1].name,null);
 assert.equal(inspectBackup(backup,{name:ordinary.t})[0].task_id,id);
 assert.equal(resolveLabel(tasks[0],tasks,['写冥想手记','健康习惯']),ordinary.t);
 assert.throws(()=>inspectBackup(backup,{task_id:other}),/NAME_UNAVAILABLE/);
 assert.throws(()=>inventory({...backup,tasks:[ordinary,ordinary]}),/INVALID_STREAKS_INVENTORY/);
 assert.throws(()=>inspectBackup({...backup,tasks:[ordinary,ordinary]},{name:ordinary.t}),/INVALID_STREAKS_BACKUP_IDENTITY/);
});
test('unnamed target is listed with a reason and cannot dispatch a write',async t=>{
 const f=fixture(t);f.service.management={config:{shortcuts:{inspect:{protocol:'streaks-backup-v2'}}},capabilities:()=>({inspect:true}),run:async()=>backup};
 let invoked=0;const invoke=async()=>{invoked++;};
 const r=await taskActions(f.service,owner('complete'),{action:'complete',task_id:other},invoke);
 assert.equal(r.error,'STREAKS_TASK_NAME_UNAVAILABLE');assert.equal(invoked,0);
});
