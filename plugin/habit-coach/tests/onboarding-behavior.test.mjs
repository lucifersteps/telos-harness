import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Repository} from '../storage/repository.mjs';
import {HabitService} from '../core/service.mjs';

// These exercise the real business state for a scripted conversation. They do
// not claim a live model, WeChat session, Shortcut or Streaks task was exercised.
function fixture(path=':memory:') {
  const now=()=>new Date('2030-01-01T04:00:00Z');
  const repository=new Repository({path,now});repository.claimOwner('personal-owner');
  const writes=[];
  const adapter={capabilities:()=>({read:false,complete:false,history:false}),
    async read(){throw new Error('unexpected app read during onboarding');},
    async complete(...args){writes.push(args);throw new Error('unexpected app write during onboarding');}};
  const service=new HabitService({repository,adapter,now});
  const owner=(event,kind='user')=>({owner_key:'personal-owner',session_id:'original-chat',source_event_id:event,input_kind:kind,timezone:'Asia/Shanghai'});
  return {repository,service,owner,writes};
}

test('unconfigured habit offers a next question without creating a placeholder or demanding App setup',t=>{
  const f=fixture();t.after(()=>f.repository.close());
  const context=f.service.context(f.owner('hello'));
  assert.equal(context.habit,null);assert.equal(context.onboarding.can_coach_without_streaks,true);
  assert.equal(context.onboarding.next_action,'ask_user');assert.equal(typeof context.onboarding.next_question,'string');
  const setup=f.service.setup(f.owner('hello'),{});
  assert.equal(setup.habit,null);assert.equal(f.repository.current('personal-owner'),null);assert.equal(f.writes.length,0);
});
test('daily meditation-journal wish with no App task preserves answers and asks minimum then cue, without accepting',t=>{
  const f=fixture();t.after(()=>f.repository.close());const name='每天写冥想手记';
  f.service.setup(f.owner('wish'),{name,answers:{streaks_task_exists:'no'}});
  const proposed=f.service.plan(f.owner('wish'),{plan:{direction:name,frequency:'daily'},accepted:false});
  assert.equal(proposed.onboarding.stage,'minimum_action');
  assert.deepEqual(proposed.onboarding.missing_information,['minimum_action']);
  let context=f.service.context(f.owner('read-before-reply'));
  assert.equal(context.habit.name,name);assert.equal(context.habit.onboarding.streaks_task_exists,'no');
  assert.equal(context.plan,null);assert.equal(context.habit.current_plan_version,null);
  assert.equal(context.latest_proposal.plan.minimum_action,undefined);
  assert.equal(context.latest_proposal.plan.cue,undefined); // Neither duration nor a bedtime was invented.
  const minimum=f.service.plan(f.owner('minimum-answer'),{plan:{minimum_action:'写一句话',completion_criteria:'写完一句就算完成，可以结束'},accepted:false});
  assert.equal(minimum.onboarding.stage,'cue_environment');assert.deepEqual(minimum.onboarding.missing_information,['cue']);
  context=f.service.context(f.owner('next'));assert.equal(context.habit.onboarding.streaks_task_exists,'no');
  assert.equal(context.habit.provider_binding,null);assert.equal(context.plan,null);assert.equal(f.writes.length,0);
});
test('partial answers and the actual pending question survive restart without a silently accepted plan',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'habit-onboarding-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'state.sqlite');const f=fixture(path);
  f.service.setup(f.owner('wish'),{name:'每天写冥想手记',answers:{streaks_task_exists:'no'}});
  f.service.plan(f.owner('wish'),{plan:{direction:'每天写冥想手记',frequency:'daily'},accepted:false});
  const question='你想接在哪个每天都会发生的行为之后？';
  f.service.plan(f.owner('minimum'),{plan:{minimum_action:'写一句',completion_criteria:'一句即完成'},accepted:false,coach:{pending_question:question}});
  f.repository.close();
  const restarted=fixture(path);t.after(()=>restarted.repository.close());const context=restarted.service.context(restarted.owner('resume'));
  assert.equal(context.coach.pending_question,question);assert.equal(context.onboarding.stage,'cue_environment');
  assert.equal(context.habit.onboarding.streaks_task_exists,'no');assert.equal(context.habit.current_plan_version,null);
  assert.equal(context.onboarding.known_plan.direction,'每天写冥想手记');
  assert.equal(context.onboarding.known_plan.frequency,'daily');assert.equal(context.onboarding.known_plan.minimum_action,'写一句');
  assert.equal(context.onboarding.known_plan.completion_criteria,'一句即完成');assert.equal(context.onboarding.known_plan.cue,undefined);
});
test('complete design asks human confirmation before App setup, and practice may continue while binding is deferred',async t=>{
  const f=fixture();t.after(()=>f.repository.close());
  f.service.setup(f.owner('all-known'),{name:'每天写冥想手记',answers:{streaks_task_exists:'unsure'}});
  const proposed=f.service.plan(f.owner('all-known'),{plan:{direction:'用手记回看自己的冥想体验',frequency:'daily',minimum_action:'写一句',completion_criteria:'一句即完成',cue:'晨间冥想结束后',environment:'笔记本放在坐垫旁'},accepted:false});
  assert.equal(proposed.onboarding.stage,'plan_confirmation');
  assert.equal(proposed.onboarding.missing_information.includes('minimum_action'),false);
  assert.equal(proposed.onboarding.missing_information.includes('streaks_task_exists'),false);
  assert.equal(proposed.habit.onboarding.streaks_task_exists,'unsure');assert.equal(proposed.habit.current_plan_version,null);
  assert.equal(proposed.habit.onboarding.day_start_confirmed,undefined); // Default midnight is not a user confirmation.
  const accepted=f.service.plan(f.owner('explicit-user-agreement'),{plan:{},accepted:true});
  assert.equal(accepted.onboarding.stage,'binding_ready');assert.equal(accepted.onboarding.next_action,'inspect_streaks_tasks');
  assert.equal(accepted.onboarding.known_plan.minimum_action,'写一句');
  const deferred=f.service.setup(f.owner('practice-first'),{answers:{binding_deferred:true}});
  assert.equal(deferred.onboarding.stage,'coaching_only');assert.equal(deferred.onboarding.needs_binding,true);
  assert.equal(deferred.onboarding.next_question,null);assert.equal(deferred.onboarding.next_action,'continue_coaching');
  const tried=await f.service.record(f.owner('real-attempt'),{action:'feedback',attempted:true,feedback:'今天已经写了一句'});
  assert.equal(tried.ok,true);assert.equal(tried.app_updated,false);
  const context=f.service.context(f.owner('after-practice'));
  assert.equal(context.coach.phase,'practicing');assert.equal(context.habit.provider_binding,null);assert.equal(f.writes.length,0);
});
test('onboarding answers are human-owned and can be revised without App writes or losing other answers',t=>{
  const f=fixture();t.after(()=>f.repository.close());
  f.service.setup(f.owner('wish'),{name:'每天写冥想手记',answers:{streaks_task_exists:'no',day_start:'04:00',day_start_confirmed:true}});
  assert.throws(()=>f.service.setup(f.owner('machine','machine'),{answers:{streaks_task_exists:'yes'}}),/HUMAN_INPUT_REQUIRED/);
  const result=f.service.setup(f.owner('correction'),{answers:{streaks_task_exists:'yes',streaks_task_name:'冥想一行记录'}});
  assert.equal(result.habit.onboarding.streaks_task_exists,'yes');assert.equal(result.habit.onboarding.streaks_task_name,'冥想一行记录');
  assert.equal(result.habit.day_start,'04:00');assert.equal(result.habit.onboarding.day_start_confirmed,true);
  assert.equal(result.habit.current_plan_version,null);assert.equal(f.writes.length,0);
});


test('confirming an existing App task asks its actual day boundary, and never treats a default as confirmed',t=>{
  const f=fixture();t.after(()=>f.repository.close());
  f.service.setup(f.owner('known-task'),{name:'每天写冥想手记',answers:{streaks_task_exists:'yes',streaks_task_name:'手记'}});
  const plan={direction:'记录冥想体验',frequency:'daily',minimum_action:'一句',completion_criteria:'写一句即可',cue:'冥想结束后',environment:'笔在手边'};
  f.service.plan(f.owner('design'),{plan,accepted:false});const accepted=f.service.plan(f.owner('confirm'),{plan:{},accepted:true});
  assert.equal(accepted.onboarding.stage,'day_start');assert.equal(accepted.habit.onboarding.day_start_confirmed,undefined);
  assert.match(accepted.onboarding.next_question,/Streaks.*每日起点/);
  const observed=f.service.setup(f.owner('actual-day-start'),{answers:{day_start:'04:00',day_start_confirmed:true}});
  assert.equal(observed.habit.day_start,'04:00');assert.equal(observed.onboarding.stage,'binding_ready');
  assert.equal(observed.onboarding.next_action,'verify_and_bind_existing_task');assert.equal(observed.app_updated,false);
});
