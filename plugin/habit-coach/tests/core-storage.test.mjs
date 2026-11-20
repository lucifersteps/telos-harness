import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {Repository} from '../storage/repository.mjs';
import {HabitService} from '../core/service.mjs';
import {habitDay,validDay} from '../core/time.mjs';

const owner={owner_key:'authorized',session_id:'chat-a',source_event_id:'event-plan',input_kind:'user',timezone:'Asia/Shanghai'};
const plan={direction:'希望在日常中读书',minimum_action:'读一页',completion_criteria:'一页即完成，可以结束',cue:'刷牙后',frequency:'daily'};
const binding={version:1,timezone:'Asia/Shanghai',day_start:'00:00',target:{name:'阅读',kind:'positive',frequency:'daily',target:1},shortcuts:{}};
function setup(t,{clock,adapter}={}) {
  const dir=mkdtempSync(join(tmpdir(),'habit-core-test-')); const path=join(dir,'data.sqlite');
  const now=clock??(()=>new Date('2026-10-30T12:00:00Z'));
  let repo=new Repository({path,now});repo.claimOwner(owner.owner_key);
  const provider=adapter??new FakeAdapter();
  const makeService=()=>new HabitService({repository:repo,adapter:provider,now});
  let service=makeService();
  const accepted=service.plan(owner,{name:'阅读',plan,accepted:true});
  const habit=accepted.habit;repo.setBinding(owner.owner_key,habit.habit_id,binding);
  t.after(()=>{repo.close();rmSync(dir,{recursive:true,force:true});});
  return {path,now,provider,habit,get repo(){return repo;},get service(){return service;},reopen(){repo.close();repo=new Repository({path,now});service=makeService();}};
}
class FakeAdapter {
  constructor(){this.writes=0;this.reads=0;this.completed=new Set();this.mode='applied';this.seen=[];}
  capabilities(){return {read:true,complete:true,history:true,today_only:true};}
  async complete(b,{day}) {
    this.writes++;this.seen.push({binding:structuredClone(b),day});
    const before={status:'incomplete',day};
    if(this.mode==='timeout-after-side-effect') {this.completed.add(day);throw new Error('timed out');}
    if(this.mode==='unknown')return {status:'unknown',dispatched:true,before,after:{status:'incomplete',day}};
    if(this.mode==='false-applied')return {status:'applied',dispatched:true,after:{status:'incomplete',day}};
    if(this.mode==='failed-after-dispatch')return {status:'failed',dispatched:true,error:'nonzero exit'};
    this.completed.add(day);return {status:'applied',dispatched:true,before,after:{status:'complete',day}};
  }
  async read(b,{day}) {this.reads++;this.seen.push({binding:structuredClone(b),day});return {status:this.completed.has(day)?'complete':'incomplete',day};}
  async history(b,range) {return {range,records:[]};}
}

test('habit day uses Shanghai and configured start, including leap-day rollover',()=>{
  assert.equal(habitDay('2026-10-30T17:00:00Z','Asia/Shanghai','04:00'),'2026-10-30');
  assert.equal(habitDay('2026-10-30T20:00:00Z','Asia/Shanghai','04:00'),'2026-10-31');
  assert.equal(habitDay('2024-02-29T17:00:00Z','Asia/Shanghai','04:00'),'2024-02-29');
  assert.equal(validDay('2026-02-30'),false);assert.equal(validDay('2024-02-29'),true);
});
test('owner is stable across sessions, all dataset operations reject another owner',t=>{
  const s=setup(t);
  assert.equal(s.service.context({...owner,session_id:'chat-b'}).habit.habit_id,s.habit.habit_id);
  assert.throws(()=>s.repo.claimOwner('attacker'),/OWNER_NOT_AUTHORIZED/);
  assert.throws(()=>s.service.context({...owner,owner_key:'attacker'}),/OWNER_NOT_AUTHORIZED/);
  assert.throws(()=>s.repo.getHabit('attacker',s.habit.habit_id),/OWNER_NOT_AUTHORIZED/);
  assert.throws(()=>s.repo.exportData('attacker'),/OWNER_NOT_AUTHORIZED/);
});
test('accepted plan remains immutable, pending proposal never silently replaces it',t=>{
  const s=setup(t);
  s.service.plan({...owner,source_event_id:'proposal'},{plan:{...plan,minimum_action:'两页'},accepted:false});
  assert.equal(s.service.context(owner).plan.plan.minimum_action,'读一页');
  s.service.plan({...owner,source_event_id:'new-plan'},{plan:{...plan,minimum_action:'半页'},accepted:true});
  assert.equal(s.repo.getPlans(owner.owner_key,s.habit.habit_id)[0].plan.minimum_action,'读一页');
  assert.equal(s.service.context(owner).plan.plan.minimum_action,'半页');
  const replay=s.service.plan(owner,{plan,accepted:true});
  assert.equal(replay.replayed,true);assert.equal(s.service.context(owner).plan.plan.minimum_action,'半页');
});
test('saving a proposal does not require full plan; accepted plan requires completion criteria',t=>{
  const s=setup(t);
  assert.doesNotThrow(()=>s.service.plan({...owner,source_event_id:'partial'},{plan:{direction:'养成阅读习惯'},accepted:false}));
  assert.throws(()=>s.service.plan({...owner,source_event_id:'bad-accept'},{plan:{completion_criteria:''},accepted:true}),/ACCEPTED_PLAN_MISSING/);
  assert.throws(()=>s.service.plan({...owner,source_event_id:'wrong-type'},{plan,accepted:'false'}),/INVALID_PLAN_ACCEPTANCE/);
});
test('state cannot claim first real practice from chat progress, failed attempt qualifies',async t=>{
  const s=setup(t);
  assert.throws(()=>s.repo.updateCoach(owner.owner_key,s.habit.habit_id,{phase:'practicing'},owner),/REAL_TRIAL_REQUIRED/);
  assert.throws(()=>s.service.plan({...owner,source_event_id:'fake-progress'},{plan,accepted:true,coach:{phase:'maintaining'}}),/REAL_TRIAL_REQUIRED/);
  assert.equal(s.repo.getPlans(owner.owner_key,s.habit.habit_id).length,1);
  await s.service.record({...owner,source_event_id:'tried'},{action:'feedback',attempted:true,experience:'打开了书，但今天读不进去'});
  assert.equal(s.service.context(owner).coach.phase,'practicing');
  assert.equal(s.provider.writes,0);
});
test('machine input cannot accept a plan, mark done, pause or resume',async t=>{
  const s=setup(t),machine={...owner,input_kind:'schedule'};
  assert.throws(()=>s.service.plan(machine,{plan,accepted:true}),/HUMAN_INPUT_REQUIRED/);
  await assert.rejects(s.service.record(machine,{action:'complete'}),/HUMAN_INPUT_REQUIRED/);
  assert.throws(()=>s.service.pause(machine),/HUMAN_INPUT_REQUIRED/);
  assert.throws(()=>s.service.resume(machine),/HUMAN_INPUT_REQUIRED/);
  assert.equal(s.provider.writes,0);
});
test('logical message replay, tool retry and concurrent calls dispatch one completion',async t=>{
  const s=setup(t),source={...owner,source_event_id:'done'};
  const replies=await Promise.all([s.service.record(source,{action:'complete'}),s.service.record(source,{action:'complete'})]);
  assert.equal(s.provider.writes,1);assert.equal(replies[0].ok,true);assert.equal(replies[1].replayed,true);
  s.reopen();
  assert.equal((await s.service.record(source,{action:'complete'})).replayed,true);
  assert.equal(s.provider.writes,1);assert.equal(s.repo.listOperations(owner.owner_key,s.habit.habit_id).length,1);
});
test('timeout after a side effect stays unknown then reconciles without redispatch',async t=>{
  const s=setup(t),source={...owner,source_event_id:'lost-receipt'};s.provider.mode='timeout-after-side-effect';
  const first=await s.service.record(source,{action:'complete'});assert.equal(first.operation.status,'unknown');
  s.reopen();
  const second=await s.service.record(source,{action:'complete'});assert.equal(second.operation.status,'applied');
  assert.equal(second.reconciled,true);assert.equal(s.provider.writes,1);assert.equal(s.provider.reads,1);
});
test('unobserved iCloud result remains unknown without inferring real-world failure',async t=>{
  const s=setup(t),source={...owner,source_event_id:'cloud-lag'};s.provider.mode='unknown';
  await s.service.record(source,{action:'complete'});
  const replay=await s.service.record(source,{action:'complete'});
  assert.equal(replay.operation.status,'unknown');assert.equal(s.provider.writes,1);assert.equal(replay.ok,false);
});
test('reported success without complete readback and nonzero after dispatch are unknown',async t=>{
  const s=setup(t);
  for(const mode of ['false-applied','failed-after-dispatch']) {
    s.provider.mode=mode;
    const result=await s.service.record({...owner,source_event_id:mode},{action:'complete'});
    assert.equal(result.operation.status,'unknown');assert.equal(result.ok,false);
  }
});
test('cross-day replay retains old date and frozen binding despite replan and rebind',async t=>{
  let time=new Date('2026-10-30T12:00:00Z');const s=setup(t,{clock:()=>time});
  const source={...owner,source_event_id:'old-day'};s.provider.mode='unknown';
  const first=await s.service.record(source,{action:'complete'});
  time=new Date('2026-10-31T12:00:00Z');
  s.service.plan({...owner,source_event_id:'changed-plan'},{plan:{...plan,minimum_action:'半页'},accepted:true});
  s.repo.setBinding(owner.owner_key,s.habit.habit_id,{...binding,target:{...binding.target,name:'新任务'}});
  const second=await s.service.record(source,{action:'complete'});
  assert.equal(second.operation.day,'2026-10-30');assert.equal(second.operation.plan_version,first.operation.plan_version);
  assert.equal(s.provider.seen.at(-1).binding.target.name,'阅读');assert.equal(s.provider.writes,1);
});
test('prepared operation cannot cross current-day-only boundary or switch target',async t=>{
  let time=new Date('2026-10-30T12:00:00Z');const s=setup(t,{clock:()=>time});
  s.repo.prepareOperation(owner.owner_key,s.habit.habit_id,{source_event_id:'prepared',action:'complete'});
  time=new Date('2026-10-31T12:00:00Z');
  const result=await s.service.record({...owner,source_event_id:'prepared'},{action:'complete'});
  assert.equal(result.operation.status,'failed');assert.equal(result.operation.error,'TODAY_ONLY_DAY_CHANGED');assert.equal(s.provider.writes,0);
});
test('archiving then starting another habit cannot redirect an old message to the new task',async t=>{
  const s=setup(t),source={...owner,source_event_id:'old-habit-done'};
  await s.service.record(source,{action:'complete'});
  s.repo.setLifecycle(owner.owner_key,s.habit.habit_id,'archived');
  const newer=s.service.plan({...owner,source_event_id:'new-habit-plan'},{name:'散步',plan:{...plan,minimum_action:'走到门口'},accepted:true});
  s.repo.setBinding(owner.owner_key,newer.habit.habit_id,{...binding,target:{...binding.target,name:'散步'}});
  await assert.rejects(s.service.record(source,{action:'complete'}),/HABIT_NOT_ACTIVE/);
  await assert.rejects(s.service.record(source,{habit_id:newer.habit.habit_id,action:'complete'}),/SOURCE_EVENT_TARGET_CONFLICT/);
  const replay=s.service.plan(owner,{name:'阅读',plan,accepted:true});
  assert.equal(replay.replayed,true);assert.equal(replay.habit.habit_id,s.habit.habit_id);
  assert.equal(s.repo.current(owner.owner_key).habit_id,newer.habit.habit_id);assert.equal(s.provider.writes,1);
});
test('crash recovery converts running to unknown; never blindly replays side effects',async t=>{
  const s=setup(t),source={...owner,source_event_id:'crash'};
  const prepared=s.repo.prepareOperation(owner.owner_key,s.habit.habit_id,{source_event_id:'crash',action:'complete'});
  s.repo.updateOperation(owner.owner_key,prepared.operation_id,{status:'running'});
  s.reopen();
  assert.equal(s.repo.getOperation(owner.owner_key,prepared.operation_id).status,'unknown');
  const result=await s.service.record(source,{action:'complete'});
  assert.equal(result.operation.status,'unknown');assert.equal(s.provider.writes,0);
});
test('plan changes and pause invalidate only owned followups; resume cannot revive them',t=>{
  const s=setup(t);
  const f=s.repo.createFollowup(owner.owner_key,s.habit.habit_id,{event_id:'followup-a',reason:'约定回顾',target_session_id:owner.session_id,due_at:'2026-10-31T12:00:00Z'});
  s.repo.updateFollowup(owner.owner_key,f.intent_id,{status:'scheduled',host_task_id:'host-a'});
  s.service.plan({...owner,source_event_id:'plan-change'},{plan:{...plan,reward:'喝茶'},accepted:true});
  assert.equal(s.repo.getFollowup(owner.owner_key,f.intent_id).status,'invalidated');
  const f2=s.repo.createFollowup(owner.owner_key,s.habit.habit_id,{event_id:'followup-b',reason:'后天回顾',target_session_id:owner.session_id,due_at:'2026-11-01T12:00:00Z'});
  s.service.pause({...owner,source_event_id:'pause'});
  assert.equal(s.repo.getFollowup(owner.owner_key,f2.intent_id).status,'invalidated');
  s.service.resume({...owner,source_event_id:'resume'});
  assert.equal(s.repo.getFollowup(owner.owner_key,f2.intent_id).status,'invalidated');
  assert.equal(s.repo.getFollowup(owner.owner_key,f.intent_id).host_task_id,'host-a');
});
test('followup machine admission source is persisted across restart',t=>{
  const s=setup(t);
  const f=s.repo.createFollowup(owner.owner_key,s.habit.habit_id,{event_id:'admitted-followup',reason:'约定回顾',target_session_id:owner.session_id,due_at:'2026-10-31T12:00:00Z'});
  s.repo.updateFollowup(owner.owner_key,f.intent_id,{status:'dispatched',admission_source_event_id:'schedule-message-one'});
  s.reopen();
  assert.equal(s.repo.getFollowup(owner.owner_key,f.intent_id).admission_source_event_id,'schedule-message-one');
});
test('restart preserves plans, pending questions, binding, followups and consistent export restore',t=>{
  const s=setup(t);
  s.repo.updateCoach(owner.owner_key,s.habit.habit_id,{pending_question:'下一次何时方便？',current_focus:'recovery'},owner);
  s.repo.createFollowup(owner.owner_key,s.habit.habit_id,{event_id:'stable-followup',reason:'约定回顾',target_session_id:owner.session_id,due_at:'2026-10-31T12:00:00Z'});
  s.reopen();
  assert.equal(s.service.context(owner).coach.pending_question,'下一次何时方便？');
  assert.equal(s.service.context(owner).habit.provider_binding.target.name,'阅读');
  const snapshot=s.repo.exportData(owner.owner_key), restored=new Repository({path:':memory:'});
  t.after(()=>restored.close());
  assert.equal(restored.importData(snapshot).ok,true);
  assert.equal(restored.getCoach(owner.owner_key,s.habit.habit_id).current_focus,'recovery');
  assert.equal(restored.getPlans(owner.owner_key,s.habit.habit_id).length,1);
  assert.equal(restored.listFollowups(owner.owner_key,s.habit.habit_id).length,1);
  assert.throws(()=>restored.importData(snapshot),/RESTORE_REQUIRES_EMPTY_DATABASE/);
  assert.equal(statSync(s.path).mode&0o777,0o600);
});
test('invalid restore rolls back owner and all rows rather than leaving a partial import',t=>{
  const s=setup(t),snapshot=s.repo.exportData();snapshot.tables.external_operations=[{owner_key:'attacker',payload:'{}'}];
  const restored=new Repository({path:':memory:'});t.after(()=>restored.close());
  assert.throws(()=>restored.importData(snapshot),/BACKUP_OWNER_MISMATCH/);
  assert.equal(restored.db.prepare('SELECT COUNT(*) AS n FROM habits').get().n,0);
  restored.claimOwner('another-authorized');
});
test('another repository instance cannot recover a live process operation',t=>{
  const s=setup(t);
  const op=s.repo.prepareOperation(owner.owner_key,s.habit.habit_id,{source_event_id:'live',action:'complete'});
  s.repo.updateOperation(owner.owner_key,op.operation_id,{status:'running'});
  assert.throws(()=>new Repository({path:s.path}),/DATABASE_IN_USE/);
  assert.equal(s.repo.getOperation(owner.owner_key,op.operation_id).status,'running');
});
test('OS lock releases on process crash; stale lock file does not block durable recovery',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'habit-lock-test-')), path=join(dir,'data.sqlite');
  const repositoryURL=new URL('../storage/repository.mjs',import.meta.url).href;
  const script=`import {Repository} from ${JSON.stringify(repositoryURL)};
const r=new Repository({path:process.argv[1]});r.claimOwner('authorized');
const h=r.createHabit('authorized',{name:'测试'});r.setBinding('authorized',h.habit_id,{version:1});
r.savePlan('authorized',h.habit_id,{plan:{minimum_action:'一步'},accepted:true,source_event_id:'plan',session_id:'chat'});
const op=r.prepareOperation('authorized',h.habit_id,{source_event_id:'write',action:'complete'});
r.updateOperation('authorized',op.operation_id,{status:'running'});console.log(JSON.stringify({operation_id:op.operation_id}));
setInterval(()=>{},1000);`;
  const child=spawn(process.execPath,['--input-type=module','-e',script,path],{stdio:['ignore','pipe','pipe']});
  let errors='';child.stderr.on('data',chunk=>{errors+=chunk;});
  t.after(()=>{if(child.exitCode===null)child.kill('SIGKILL');rmSync(dir,{recursive:true,force:true});});
  const ready=await Promise.race([once(child.stdout,'data'),once(child,'exit').then(()=>{throw new Error(errors||'Child exited before lock acquisition');})]);
  const {operation_id}=JSON.parse(String(ready[0]));
  assert.throws(()=>new Repository({path}),/DATABASE_IN_USE/);
  const exited=once(child,'exit');child.kill('SIGKILL');await exited;
  const recovered=new Repository({path});
  try {assert.equal(recovered.getOperation('authorized',operation_id).status,'unknown');}
  finally {recovered.close();}
});
test('plan, current version and followup invalidation roll back if coach persistence fails',t=>{
  const s=setup(t);
  const f=s.repo.createFollowup(owner.owner_key,s.habit.habit_id,{event_id:'tx-followup',reason:'约定回顾',target_session_id:owner.session_id,due_at:'2026-10-31T12:00:00Z'});
  const original=s.repo.updateCoach;s.repo.updateCoach=()=>{throw new Error('SIMULATED_STORAGE_ERROR');};
  assert.throws(()=>s.service.plan({...owner,source_event_id:'atomic-plan'},{plan:{...plan,minimum_action:'半页'},accepted:true}),/SIMULATED_STORAGE_ERROR/);
  s.repo.updateCoach=original;
  assert.equal(s.repo.getPlans(owner.owner_key,s.habit.habit_id).length,1);
  assert.equal(s.repo.getHabit(owner.owner_key,s.habit.habit_id).current_plan_version,1);
  assert.equal(s.repo.getFollowup(owner.owner_key,f.intent_id).status,'prepared');
});
test('restored in-flight writes immediately become unknown even before reopening',t=>{
  const s=setup(t),op=s.repo.prepareOperation(owner.owner_key,s.habit.habit_id,{source_event_id:'restored-running',action:'complete'});
  s.repo.updateOperation(owner.owner_key,op.operation_id,{status:'running'});
  const restore=new Repository({path:':memory:'});t.after(()=>restore.close());
  restore.importData(s.repo.exportData());
  assert.equal(restore.getOperation(owner.owner_key,op.operation_id).status,'unknown');
});

function onboardingFixture(t) {
  const repository=new Repository({path:':memory:'});repository.claimOwner(owner.owner_key);
  const provider=new FakeAdapter();let source=0;
  const service=new HabitService({repository,adapter:provider});
  t.after(()=>repository.close());
  return {repository,service,provider,source:()=>({...owner,source_event_id:`onboarding-${++source}`})};
}
test('empty dataset starts one conversational question without a placeholder habit or accepted plan',t=>{
  const s=onboardingFixture(t),context=s.service.context(s.source());
  assert.equal(context.habit,null);assert.equal(context.onboarding.stage,'direction');
  assert.match(context.onboarding.next_question,/什么习惯/);
  const noName=s.service.setup(s.source(),{});
  assert.equal(noName.habit,null);assert.equal(s.repository.current(owner.owner_key),null);
  const named=s.service.setup(s.source(),{name:'每天写冥想手记',answers:{streaks_task_exists:'no'}});
  assert.equal(named.habit.current_plan_version,null);assert.equal(named.onboarding.stage,'direction');
  assert.equal(s.repository.getCoach(owner.owner_key,named.habit.habit_id).pending_question,named.onboarding.next_question);
  assert.equal(s.provider.writes,0);assert.equal(s.provider.reads,0);
});
test('partial conversational plan answers merge into immutable full snapshots and remain visible',t=>{
  const s=onboardingFixture(t);s.service.setup(s.source(),{name:'阅读'});
  const initial=s.service.plan(s.source(),{plan:{direction:'让生活里有阅读',frequency:'daily'}});
  assert.equal(initial.onboarding.stage,'minimum_action');
  const minimal=s.service.plan(s.source(),{plan:{minimum_action:'读一页',completion_criteria:'读完一页就结束'}});
  assert.equal(minimal.revision.plan.direction,'让生活里有阅读');assert.equal(minimal.onboarding.stage,'cue_environment');
  const cue=s.service.plan(s.source(),{plan:{cue:'刷牙后',environment:'书放在床边'}});
  assert.equal(cue.onboarding.stage,'plan_confirmation');
  assert.equal(cue.onboarding.known_plan.minimum_action,'读一页');
  assert.equal(initial.revision.plan.minimum_action,undefined);
  const accepted=s.service.plan(s.source(),{plan:{},accepted:true});
  assert.equal(accepted.revision.plan.cue,'刷牙后');assert.equal(s.service.context(s.source()).latest_proposal,null);
  const revision=s.service.plan(s.source(),{plan:{reward:'喝杯茶'}});
  assert.equal(revision.revision.plan.minimum_action,'读一页');assert.equal(revision.revision.plan.reward,'喝杯茶');
  const cleared=s.service.plan(s.source(),{plan:{minimum_action:''}});
  assert.equal(cleared.onboarding.stage,'minimum_action');assert.equal(cleared.onboarding.known_plan.minimum_action,'');
});
test('frequency is asked instead of invented, and non-daily requests remain unchanged',t=>{
  const s=onboardingFixture(t);s.service.setup(s.source(),{name:'阅读'});
  const {frequency,...withoutFrequency}=plan;
  const proposal=s.service.plan(s.source(),{plan:{...withoutFrequency,environment:'无需准备'}});
  assert.equal(proposal.onboarding.stage,'frequency');assert.equal(proposal.revision.plan.frequency,undefined);
  const weekly=s.service.plan(s.source(),{plan:{frequency:'weekly'}});
  assert.equal(weekly.onboarding.stage,'plan_confirmation');assert.equal(weekly.onboarding.known_plan.frequency,'weekly');
  const accepted=s.service.plan(s.source(),{plan:{},accepted:true});
  assert.equal(accepted.revision.plan.frequency,'weekly');assert.equal(accepted.app_updated,false);
});
test('plan confirmation and first practice work without a Streaks task; deferred binding stays optional',async t=>{
  const s=onboardingFixture(t);s.service.setup(s.source(),{name:'阅读',answers:{streaks_task_exists:'no'}});
  const proposal=s.service.plan(s.source(),{plan:{...plan,environment:'书放在床边'}});
  assert.equal(proposal.onboarding.stage,'plan_confirmation');
  const accepted=s.service.plan(s.source(),{plan:{},accepted:true});
  assert.equal(accepted.onboarding.stage,'binding_ready');assert.match(accepted.onboarding.next_question,/先试做/);
  assert.equal(s.repository.getCoach(owner.owner_key,accepted.habit.habit_id).phase,'trial');
  const deferred=s.service.setup(s.source(),{answers:{binding_deferred:true}});
  assert.equal(deferred.onboarding.stage,'coaching_only');assert.equal(deferred.onboarding.needs_binding,true);
  assert.equal(deferred.onboarding.can_coach_without_streaks,true);
  await s.service.record(s.source(),{action:'feedback',attempted:true,experience:'读了一页'});
  assert.equal(s.service.context(s.source()).coach.phase,'practicing');assert.equal(s.provider.writes,0);
});
test('setup day confirmation is human-only, local and cannot rewrite a bound Streaks day boundary',t=>{
  const s=onboardingFixture(t),created=s.service.setup(s.source(),{name:'阅读'});
  assert.throws(()=>s.service.setup({...s.source(),input_kind:'schedule'},{answers:{day_start:'04:00',day_start_confirmed:true}}),/HUMAN_INPUT_REQUIRED/);
  const confirmed=s.service.setup(s.source(),{answers:{day_start:'04:00',day_start_confirmed:true}});
  assert.equal(confirmed.habit.day_start,'04:00');assert.equal(confirmed.app_updated,false);
  assert.equal(confirmed.habit.onboarding.day_start_confirmed,true);
  const source=s.source();s.service.setup(source,{answers:{streaks_task_exists:'no'}});
  assert.equal(s.service.setup(source,{answers:{streaks_task_exists:'no'}}).replayed,true);
  s.repository.setBinding(owner.owner_key,created.habit.habit_id,{...binding,day_start:'04:00'});
  assert.throws(()=>s.service.setup(s.source(),{answers:{day_start:'00:00',day_start_confirmed:true}}),/DAY_START_CHANGE_REQUIRES_REBINDING/);
  assert.equal(s.repository.getHabit(owner.owner_key,created.habit.habit_id).day_start,'04:00');assert.equal(s.provider.writes,0);
});
test('human task change detaches old binding, invalidates reminders and retains original operation target for reconciliation',async t=>{
  const s=setup(t),source={...owner,source_event_id:'old-bound-write'};
  s.provider.mode='unknown';await s.service.record(source,{action:'complete'});
  const followup=s.repo.createFollowup(owner.owner_key,s.habit.habit_id,{event_id:'bound-task-followup',reason:'约定回顾',target_session_id:owner.session_id,due_at:'2026-10-31T12:00:00Z'});
  const oldVersion=s.repo.getHabit(owner.owner_key,s.habit.habit_id).binding_version;
  const changed=s.service.setup({...owner,source_event_id:'new-target-name'},{answers:{streaks_task_exists:'yes',streaks_task_name:'新阅读任务'}});
  assert.equal(changed.habit.provider_binding,null);assert.equal(changed.habit.sync_status,'rebind_required');
  assert.equal(changed.habit.binding_version,oldVersion+1);
  assert.equal(s.repo.getFollowup(owner.owner_key,followup.intent_id).status,'invalidated');
  await assert.rejects(s.service.record({...owner,source_event_id:'new-write-without-binding'},{action:'complete'}),/STREAKS_BINDING_REQUIRED/);
  await s.service.record(source,{action:'complete'});
  assert.equal(s.provider.seen.at(-1).binding.target.name,'阅读');assert.equal(s.provider.writes,1);
});
test('reporting no/uncertain App task never leaves an old binding writable',t=>{
  const s=setup(t);
  for(const exists of ['no','unsure']) {
    s.repo.setBinding(owner.owner_key,s.habit.habit_id,binding);
    const result=s.service.setup({...owner,source_event_id:`exists-${exists}`},{answers:{streaks_task_exists:exists}});
    assert.equal(result.habit.provider_binding,null);assert.equal(result.app_updated,false);
  }
});
