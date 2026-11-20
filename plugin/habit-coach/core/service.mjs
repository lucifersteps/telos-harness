import {habitDay,validDay,dayOffset} from './time.mjs';
import {completionTargets} from './native-completion.mjs';
import {METHODS,validateCoach} from './methods.mjs';
import {onboardingContext} from './onboarding.mjs';
import {manageStreaks} from './management.mjs';
import {validateCompletionConfig} from './completion-binding.mjs';
import {normalizeSchedule,sameSchedule,scheduleLabel} from './schedule.mjs';

const acceptedFields=['direction','minimum_action','completion_criteria','cue','frequency'];
const safePlanFields=new Set(['direction','reason','identity','action','minimum_action','completion_criteria','cue','location','frequency','environment','attraction','reward']);
const userInput=owner=>['user','human'].includes(owner.input_kind);
const requireHuman=owner=>{if(!userInput(owner)) throw new Error('HUMAN_INPUT_REQUIRED');};
const requireSource=owner=>{
  if(!owner || typeof owner.owner_key!=='string' || !owner.owner_key || typeof owner.session_id!=='string' || !owner.session_id)
    throw new Error('TRUSTED_OWNER_REQUIRED');
  if(typeof owner.source_event_id!=='string'||!owner.source_event_id) throw new Error('SOURCE_EVENT_REQUIRED');
};

/** Business logic only: no model loop, clock polling or transport queue. */
export class HabitService {
  constructor({repository,adapter,management,completionConfig,now=()=>new Date(),day_start='00:00',timezone='Asia/Shanghai'}) {
    habitDay(now(),timezone,day_start);
    validateCompletionConfig(completionConfig);this.completionConfig=structuredClone(completionConfig);
    this.repository=repository; this.adapter=adapter; this.management=management; this.now=now; this.locks=new Map(); this.day_start=day_start; this.timezone=timezone;
  }
  habit(owner,id) {
    requireSource(owner);
    const pinned=this.repository.sourceHabit(owner.owner_key,owner.source_event_id);
    if(pinned&&id&&pinned!==id) throw new Error('SOURCE_EVENT_TARGET_CONFLICT');
    const target=id??pinned;
    const habit=target?this.repository.getHabit(owner.owner_key,target):this.repository.current(owner.owner_key);
    if(!habit) throw new Error(this.repository.listHabits(owner.owner_key).length?'AMBIGUOUS_HABIT: provide habit_id':'NO_CURRENT_HABIT');
    return habit;
  }
  context(owner,{habit_id}={}) {
    requireSource(owner);
    const taskActionsAvailable=this.management?.config?.shortcuts?.inspect?.protocol==='streaks-backup-v2'&&this.management.capabilities().inspect===true;
    const task_actions={available:taskActionsAvailable,history:taskActionsAvailable,history_tool:'habit_tasks',history_requires_coaching_binding:false,completion_mode:'one_increment',task_types:'ordinary_positive_counter',requires_coaching_binding:false,supports_multiple_segments:true,creation_schedule_limits_do_not_apply:true,additional_occurrence_requires_explicit_report:true};
    const habits=this.repository.listHabits(owner.owner_key).map(h=>({habit_id:h.habit_id,name:h.name,lifecycle:h.lifecycle,requested_schedule:h.requested_schedule??null,streaks_task_id:h.management_binding?.task_id??h.provider_binding?.target?.task_id??null}));
    const habit=habit_id?this.repository.getHabit(owner.owner_key,habit_id):this.repository.current(owner.owner_key);
    if(!habit) return {habit:null,habits,task_actions,selection_required:habits.length>1,onboarding:habits.length?{stage:'select_habit',next_action:'select_habit',next_question:'这次要继续哪一个习惯？',can_coach_without_streaks:true}:onboardingContext(),management_capabilities:this.management?.capabilities()??{inspect:false,create:false,update:false,delete:false},next_step:habits.length?'根据用户名称和上下文选择 habit_id；不能猜测目标。新增习惯使用 habit_setup(action=create)。':'询问用户希望改善的日常和在意的理由；用户参与后再保存计划。'};
    const plans=this.repository.getPlans(owner.owner_key,habit.habit_id);
    const state=this.repository.getCoach(owner.owner_key,habit.habit_id);
    const capabilities=habit.provider_binding?this.adapter.capabilities(habit.provider_binding):{read:false,complete:false,history:false,reason:'STREAKS_BINDING_REQUIRED'};
    if(plans.find(p=>p.version===habit.current_plan_version)?.plan.frequency!=='daily') {
      capabilities.complete=false;
      if(habit.provider_binding)capabilities.reason='PLAN_SCHEDULE_NOT_VERIFIED_IN_APP';
    }
    const operations=this.repository.listOperations(owner.owner_key,habit.habit_id);
    return {habit,habits,task_actions,selection_required:false,completion_targets:completionTargets(this.management,habit,operations).map(({task_id,name,current})=>({task_id,name,current,habit_id:habit.habit_id})),onboarding:onboardingContext({habit,plans}),plan:plans.find(p=>p.version===habit.current_plan_version)??null,latest_proposal:[...plans].reverse().find(p=>!p.accepted&&p.version>(habit.current_plan_version??0))??null,coach:state,
      recent_events:this.repository.events(owner.owner_key,habit.habit_id,8),
      pending_operations:operations.filter(op=>['prepared','running','unknown'].includes(op.status)),
      followups:this.repository.listFollowups(owner.owner_key,habit.habit_id).filter(f=>!['cancelled','invalidated','processed','expired'].includes(f.status)),
      method:METHODS.find(m=>m.focus===state.current_focus),
      capabilities,
      management_capabilities:this.management?.capabilities()??{inspect:false,create:false,update:false,delete:false},
      habit_day:habitDay(this.now(),habit.timezone,habit.day_start),
      evidence_note:'用户陈述、Streaks观察和导师假设分别保留。未记录或未同步不能证明没有行动。',
    };
  }
  setup(owner,{habit_id,name,answers={},coach,action,schedule}={}) {
    requireSource(owner);requireHuman(owner);
    if(action!==undefined&&!['create','update'].includes(action))throw Error('INVALID_SETUP_ACTION');
    if(action==='create'&&habit_id)throw Error('CREATE_DOES_NOT_ACCEPT_HABIT_ID');
    if(action==='update'&&!habit_id)throw Error('HABIT_ID_REQUIRED');
    if(name!==undefined&&(typeof name!=='string'||!name.trim()))throw Error('INVALID_HABIT_NAME');
    if(schedule!==undefined)schedule=normalizeSchedule(schedule);
    if(!answers||typeof answers!=='object'||Array.isArray(answers))throw new Error('INVALID_SETUP_ANSWERS');
    if(coach)validateCoach(coach);
    return this.repository.transaction(()=>{
      const pinned=this.repository.sourceHabit(owner.owner_key,owner.source_event_id);
      if(pinned&&habit_id&&pinned!==habit_id)throw new Error('SOURCE_EVENT_TARGET_CONFLICT');
      const target=habit_id??pinned;
      let habit=target?this.repository.getHabit(owner.owner_key,target):name?this.repository.namedHabit(owner.owner_key,name):this.repository.current(owner.owner_key);
      const prior=habit&&this.repository.events(owner.owner_key,habit.habit_id,100000).find(e=>e.source_event_id===owner.source_event_id&&e.kind==='decision'&&e.data?.action==='setup');
      if(prior){
        if(prior.data.name!==(name??null)||JSON.stringify(prior.data.answers)!==JSON.stringify(answers)||(schedule!==undefined&&(!prior.data.schedule||!sameSchedule(schedule,prior.data.schedule))))throw Error('SOURCE_EVENT_REQUEST_CONFLICT');
        return {ok:true,habit,onboarding:onboardingContext({habit,plans:this.repository.getPlans(owner.owner_key,habit.habit_id)}),replayed:true,app_updated:false};
      }
      if(habit&&name!==undefined&&name!==habit.name&&!(action==='update'&&habit_id))throw Error('HABIT_NAME_CHANGE_REQUIRES_EXPLICIT_UPDATE');
      if(habit&&name!==undefined&&name!==habit.name&&this.repository.namedHabit(owner.owner_key,name))throw Error('HABIT_ALREADY_EXISTS');
      if(habit&&action==='create')throw Error('HABIT_ALREADY_EXISTS: use the existing habit_id');
      if(!habit&&!name&&this.repository.listHabits(owner.owner_key).length)throw Error('AMBIGUOUS_HABIT: provide habit_id');
      if(!habit&&!name)return {ok:true,habit:null,onboarding:onboardingContext(),app_updated:false};
      if(!habit)habit=this.repository.createHabit(owner.owner_key,{name,timezone:this.timezone,day_start:this.day_start});
      if(habit.lifecycle==='archived')throw new Error('ARCHIVED_HABIT');
      habit=this.repository.updateOnboarding(owner.owner_key,habit.habit_id,{name,answers});
      if(schedule!==undefined){habit.requested_schedule=schedule;habit=this.repository.saveHabit(habit);}
      const onboarding=onboardingContext({habit,plans:this.repository.getPlans(owner.owner_key,habit.habit_id)});
      this.repository.updateCoach(owner.owner_key,habit.habit_id,{pending_question:onboarding.next_question,...coach},owner);
      this.repository.appendEvent(owner.owner_key,habit.habit_id,{source_event_id:owner.source_event_id,session_id:owner.session_id,kind:'decision',data:{action:'setup',name:name??null,answers,...(schedule?{schedule}:{})}});
      return {ok:true,habit,onboarding,app_updated:false,note:'仅保存对话中的习惯设置。Streaks任务、每日起点和快捷指令配置需独立核对。'};
    });
  }
  plan(owner,args={}) {
    return this.repository.transaction(()=>this.planTransaction(owner,args));
  }
  planTransaction(owner,{habit_id,name,plan,accepted=false,coach}={}) {
    requireSource(owner); requireHuman(owner);
    if(typeof accepted!=='boolean') throw new Error('INVALID_PLAN_ACCEPTANCE');
    if(!plan || typeof plan!=='object' || Array.isArray(plan)) throw new Error('INVALID_PLAN');
    for(const [key,value] of Object.entries(plan)) {
      if(!safePlanFields.has(key)) throw new Error(`INVALID_PLAN_FIELD: ${key}`);
      if(typeof value!=='string'||value.length>4000) throw new Error(`INVALID_PLAN_VALUE: ${key}`);
    }
    if(coach) validateCoach(coach);
    const pinned=this.repository.sourceHabit(owner.owner_key,owner.source_event_id);
    if(pinned&&habit_id&&pinned!==habit_id) throw new Error('SOURCE_EVENT_TARGET_CONFLICT');
    const target=habit_id??pinned;
    let habit=target?this.repository.getHabit(owner.owner_key,target):name?this.repository.namedHabit(owner.owner_key,name):this.repository.current(owner.owner_key);
    if(habit&&name!==undefined&&name!==habit.name)throw Error('HABIT_NAME_TARGET_MISMATCH');
    if(!habit&&!name&&this.repository.listHabits(owner.owner_key).length)throw Error('AMBIGUOUS_HABIT: provide habit_id');
    if(habit) {
      const prior=this.repository.getPlans(owner.owner_key,habit.habit_id).find(p=>p.source_event_id===owner.source_event_id&&p.accepted===accepted);
      if(prior) return {ok:true,revision:prior,habit,onboarding:onboardingContext({habit,plans:this.repository.getPlans(owner.owner_key,habit.habit_id)}),replayed:true,app_updated:false};
      if(coach && ['practicing','maintaining'].includes(coach.phase) && !this.repository.events(owner.owner_key,habit.habit_id,100000).some(e=>e.kind==='user_report'&&e.data?.attempted===true)) throw new Error('REAL_TRIAL_REQUIRED');
      if(coach && ['trial','practicing','maintaining'].includes(coach.phase) && !accepted && !habit.current_plan_version) throw new Error('ACCEPTED_PLAN_REQUIRED');
    } else if(coach && ['practicing','maintaining'].includes(coach.phase)) throw new Error('REAL_TRIAL_REQUIRED');
    if(!habit) {
      if(!name?.trim()) throw new Error('HABIT_NAME_REQUIRED');
      habit=this.repository.createHabit(owner.owner_key,{name,timezone:this.timezone,day_start:this.day_start});
    }
    if(habit.lifecycle==='archived') throw new Error('ARCHIVED_HABIT');
    const revisions=this.repository.getPlans(owner.owner_key,habit.habit_id);
    const base=[...revisions].reverse().find(p=>!p.accepted&&p.version>(habit.current_plan_version??0))??revisions.find(p=>p.version===habit.current_plan_version);
    plan={...(habit.requested_schedule?{frequency:scheduleLabel(habit.requested_schedule)}:{}),...base?.plan,...plan};
    if(accepted) {
      for(const field of acceptedFields) if(!plan[field]?.trim()) throw new Error(`ACCEPTED_PLAN_MISSING: ${field}`);
    }
    const revision=this.repository.savePlan(owner.owner_key,habit.habit_id,{plan,accepted,source_event_id:owner.source_event_id,session_id:owner.session_id});
    const oldState=this.repository.getCoach(owner.owner_key,habit.habit_id);
    const phase=accepted && ['discovering','designing'].includes(oldState.phase)?'trial':oldState.phase;
    const updatedHabit=this.repository.getHabit(owner.owner_key,habit.habit_id);
    const onboarding=onboardingContext({habit:updatedHabit,plans:this.repository.getPlans(owner.owner_key,habit.habit_id)});
    const patch={pending_question:onboarding.next_question,...(accepted?{phase,current_focus:'first_trial'}:{}),...coach};
    if(Object.keys(patch).length) this.repository.updateCoach(owner.owner_key,habit.habit_id,patch,owner);
    return {ok:true,revision,habit:updatedHabit,onboarding,app_updated:false,
      note:accepted?'已保存用户认可的辅导计划。Streaks配置需独立核对；最小版本完成即可结束。':'已保存提案，尚未成为用户认可的有效计划。'};
  }
  async serialized(key,fn) {
    const prior=this.locks.get(key)??Promise.resolve();
    let release; const lock=new Promise(resolve=>{release=resolve;});
    this.locks.set(key,lock);
    await prior;
    try {return await fn();} finally {release(); if(this.locks.get(key)===lock) this.locks.delete(key);}
  }
  async streaks(owner,args={}) {
    requireSource(owner);
    return manageStreaks(this,owner,args);
  }
  async record(owner,{habit_id,action='feedback',day,feedback,attempted,experience,signal}={}) {
    requireSource(owner); requireHuman(owner);
    if(!['feedback','complete'].includes(action)) throw new Error('UNSUPPORTED_RECORD_ACTION');
    if(day!==undefined&&!validDay(day)) throw new Error('INVALID_HABIT_DAY');
    for(const text of [feedback,experience]) if(text!==undefined&&(typeof text!=='string'||text.length>4000)) throw new Error('INVALID_FEEDBACK');
    if(attempted!==undefined&&typeof attempted!=='boolean') throw new Error('INVALID_ATTEMPT');
    const habit=this.habit(owner,habit_id);
    if(habit.lifecycle!=='active') throw new Error('HABIT_NOT_ACTIVE');
    // A human's feedback is evidence of their statement, never an independent daily ledger.
    const report=this.repository.appendEvent(owner.owner_key,habit.habit_id,{source_event_id:owner.source_event_id,session_id:owner.session_id,kind:'user_report',data:{feedback:feedback??null,attempted:attempted??(action==='complete'?true:null),experience:experience??null,reported_day:day??null,requested_action:action}});
    if(report.data?.attempted===true&&habit.current_plan_version) {
      const state=this.repository.getCoach(owner.owner_key,habit.habit_id);
      this.repository.updateCoach(owner.owner_key,habit.habit_id,{phase:['discovering','designing','trial'].includes(state.phase)?'practicing':state.phase,current_focus:'feedback'},owner);
    }
    if(action==='feedback') return {ok:true,report,app_updated:false};
    return this.serialized(`streaks:${owner.owner_key}`,async()=>{
      if(this.repository.listOperations(owner.owner_key,habit.habit_id).some(op=>(op.action.startsWith('streaks_')||op.action==='native_complete')&&['prepared','running','unknown'].includes(op.status)))return {ok:false,app_updated:false,error:'UNRESOLVED_STREAKS_OPERATION'};
      const acceptedPlan=this.repository.getPlans(owner.owner_key,habit.habit_id).find(p=>p.version===habit.current_plan_version);
      if(acceptedPlan&&acceptedPlan.plan.frequency!=='daily')throw new Error('PLAN_SCHEDULE_NOT_VERIFIED_IN_APP');
      const op=this.repository.prepareOperation(owner.owner_key,habit.habit_id,{source_event_id:owner.source_event_id,action:'complete',day,params:{}});
      if(op.status==='unknown'||op.status==='running') return this.reconcile(owner,op,{signal});
      if(op.status!=='prepared') return {ok:op.status==='applied',operation:op,replayed:true,app_updated:false};
      const current=this.repository.getHabit(owner.owner_key,habit.habit_id);
      if(current.lifecycle!=='active'||current.current_plan_version!==op.plan_version||current.binding_version!==op.binding_version) {
        const failed=this.repository.updateOperation(owner.owner_key,op.operation_id,{status:'failed',error:'PINNED_TARGET_CHANGED_BEFORE_DISPATCH',dispatched:false});
        return {ok:false,operation:failed,app_updated:false};
      }
      const capabilities=this.adapter.capabilities(op.binding);
      if(!capabilities.complete) {
        const failed=this.repository.updateOperation(owner.owner_key,op.operation_id,{status:'failed',error:'COMPLETE_CAPABILITY_NOT_VERIFIED',dispatched:false});
        return {ok:false,operation:failed,app_updated:false};
      }
      if(capabilities.today_only&&op.day!==habitDay(this.now(),op.binding.timezone??current.timezone,op.binding.day_start??current.day_start)) {
        const failed=this.repository.updateOperation(owner.owner_key,op.operation_id,{status:'failed',error:'TODAY_ONLY_DAY_CHANGED',dispatched:false});
        return {ok:false,operation:failed,app_updated:false};
      }
      if(signal?.aborted) {
        const failed=this.repository.updateOperation(owner.owner_key,op.operation_id,{status:'failed',error:'CANCELLED_BEFORE_DISPATCH',dispatched:false});
        return {ok:false,operation:failed,app_updated:false};
      }
      // SQLite CAS also prevents a second plugin process from dispatching this prepared operation.
      this.repository.updateOperation(owner.owner_key,op.operation_id,{status:'running'},{expectedStatus:'prepared'});
      let result;
      try {result=await this.adapter.complete(op.binding,{day:op.day,signal});}
      catch(error) {result={status:'unknown',error:String(error?.message??error),dispatched:true};}
      let status=result.status;
      if(status==='failed'&&result.dispatched!==false) status='unknown';
      if(status==='applied'&&(!result.after||result.after.status!=='complete'||result.after.day!==op.day)) status='unknown';
      if(!['applied','failed','unknown'].includes(status)) status='unknown';
      const done=this.repository.updateOperation(owner.owner_key,op.operation_id,{status,before:result.before??null,after:result.after??null,error:result.error??null,dispatched:result.dispatched??true});
      const applied = done.status === 'applied';
      return {
        ok: applied,
        operation: done,
        app_updated: applied && done.dispatched === true,
        ...(applied && result.already_complete ? {already_complete:true} : {}),
        ...(done.status === 'unknown' ? {note:'写入结果未知；先读回核对，不自动重试写入。'} : {})
      };
    });
  }
  async reconcile(owner,op,{signal}={}) {
    // Reconciliation can read the original target after rebinding; it never writes either target.
    let observation;
    try { observation=await this.adapter.read(op.binding,{day:op.day,signal}); }
    catch(error) { return {ok:false,operation:op,app_updated:false,reconciled:false,note:'原目标暂时无法核对，保留未知结果。',error:String(error?.message??error)}; }
    const applied=observation?.status==='complete'&&observation.day===op.day;
    const done=this.repository.updateOperation(owner.owner_key,op.operation_id,{status:applied?'applied':'unknown',after:observation??null,reconciled_at:new Date(this.now()).toISOString(),error:applied?null:op.error});
    return {ok:applied,operation:done,app_updated:false,reconciled:true,note:applied?'已读回原任务的完成状态。':'尚未观察到可确认的完成记录；这不能证明没有行动，也不会自动重试。'};
  }
  async review(owner,{habit_id,start,end,signal}={}) {
    const habit=this.habit(owner,habit_id);
    const until=end??habitDay(this.now(),habit.timezone,habit.day_start), from=start??dayOffset(until,-6);
    if(!validDay(from)||!validDay(until)||from>until) throw new Error('INVALID_REVIEW_RANGE');
    const capabilities=habit.provider_binding?this.adapter.capabilities(habit.provider_binding):{};
    let observations=null,error=null;
    if(capabilities.history) {
      try {observations=await this.adapter.history(habit.provider_binding,{start:from,end:until,signal});}
      catch(e) {error=String(e?.message??e);}
    } else error='HISTORY_CAPABILITY_NOT_VERIFIED';
    return {habit_id:habit.habit_id,range:{start:from,end:until},observations,observed_at:new Date(this.now()).toISOString(),source:'Streaks',error,
      ...(error==='HISTORY_CAPABILITY_NOT_VERIFIED'?{history_query:{tool:'habit_tasks',arguments:{action:'history',start:from,end:until,...(habit.management_binding?.task_id?{task_id:habit.management_binding.task_id}:{})},note:'App历史通过通用只读导出查询，无需绑定辅导计划；未绑定时不把所有任务的历史归给当前辅导计划。'}}:{}),
      user_reports:this.repository.events(owner.owner_key,habit.habit_id,12).filter(e=>e.kind==='user_report'),
      method:METHODS.find(m=>m.focus==='review'),
      note:'App未记录、读取失败或iCloud尚未同步，不等于用户没有行动。跳过、部分完成和完成是不同状态；连续天数不直接证明每日行为。先让用户决定维持、微调或暂停。'};
  }
  pause(owner,{habit_id}={}) {
    requireHuman(owner); const habit=this.habit(owner,habit_id);
    return {ok:true,habit:this.repository.setLifecycle(owner.owner_key,habit.habit_id,'paused'),app_updated:false,note:'辅导已暂停，所属回访已失效。Streaks暂停需在App中单独操作。'};
  }
  resume(owner,{habit_id}={}) {
    requireHuman(owner); const habit=this.habit(owner,habit_id);
    return {ok:true,habit:this.repository.setLifecycle(owner.owner_key,habit.habit_id,'active'),app_updated:false,note:'辅导已恢复；旧回访不会自动复活，新回访时间需与用户重新约定。'};
  }
}
