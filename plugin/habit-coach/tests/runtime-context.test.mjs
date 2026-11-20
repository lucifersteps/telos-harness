import test from 'node:test';
import assert from 'node:assert/strict';
import {habitContextView,habitHistoryFacts,stableContext} from '../plugin/runtime-context.mjs';

test('history facts retain accepted plans and coaching changes but exclude polling churn',()=>{
  const state={habit:{id:'h',name:'阅读',lifecycle:'active'},plan:{version:1,accepted:true,plan:{cue:'早餐后'}},coach:{next_step:'读一页'},habit_day:{date:'today'}};
  assert.deepEqual(habitHistoryFacts(state),habitHistoryFacts({...state,habit_day:{date:'tomorrow'},unresolved_operations:[{id:'op'}]}));
  assert.notDeepEqual(habitHistoryFacts(state),habitHistoryFacts({...state,plan:{...state.plan,version:2}}));
  assert.deepEqual(habitHistoryFacts({}),{});
});

test('metadata refreshes do not churn snapshots; plans, questions, dates and unknown operations stay visible',()=>{
  const current={habit:{habit_id:'h',name:'阅读',lifecycle:'active',management_binding:{task_id:'streaks',name:'阅读',schedule:{kind:'daily'},observed_at:'before'}},
    habits:[{habit_id:'h',name:'阅读'}],selection_required:false,task_actions:{available:true},management_capabilities:{create:false},
    plan:{version:1,accepted:true,plan:{minimum_action:'读一页'},created_at:'before',source_event_id:'old'},latest_proposal:null,
    coach:{phase:'trial',pending_question:'准备何时试一次？',hypotheses:['还需要找时间'],updated_at:'before'},
    onboarding:{stage:'coaching_only',next_question:null,known_plan:{minimum_action:'读一页'}},habit_day:'2026-11-04',capabilities:{complete:false},
    completion_targets:[{task_id:'streaks',habit_id:'h'}],pending_operations:[{operation_id:'op',action:'complete',day:'2026-11-04',status:'unknown',updated_at:'before'}]};
  const before=structuredClone(current),view=habitContextView(current,{available:false,code:'UNAVAILABLE',reason:'长说明'});
  const refreshed=structuredClone(current);refreshed.plan.created_at='after';refreshed.plan.source_event_id='new';refreshed.coach.updated_at='after';refreshed.habit.management_binding.observed_at='after';
  assert.equal(stableContext(view),stableContext(habitContextView(refreshed,{available:false,code:'UNAVAILABLE',reason:'另一长说明'})));
  assert.equal(view.plan.plan.minimum_action,'读一页');assert.equal(view.coach.pending_question,'准备何时试一次？');
  assert.deepEqual(view.unresolved_operations,[{operation_id:'op',action:'complete',day:'2026-11-04',status:'unknown'}]);
  assert.equal(view.app_capabilities.complete,false);assert.deepEqual(view.completion_targets,current.completion_targets);
  refreshed.habit_day='2026-11-05';assert.notEqual(stableContext(view),stableContext(habitContextView(refreshed,{available:false,code:'UNAVAILABLE'})));
  assert.deepEqual(current,before);
});
