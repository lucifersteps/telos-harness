import {createHash} from 'node:crypto';
import {habitDay} from '../core/time.mjs';
export const FEATURE='dsh-habit-coach';
const finalStatuses=new Set(['invalidated','cancelled','processed','expired']);
const human=owner=>{if(owner.input_kind!=='user')throw new Error('HUMAN_AGREEMENT_REQUIRED');};

export function followupCapabilities(bridge) {
  const available=[1,2].includes(bridge?.version)&&['registerFeature','scheduleFollowup','cancelFeatureFollowup','listFeatureFollowups'].every(name=>typeof bridge[name]==='function');
  return {available,provider:available?(bridge.version===2?'telos-proactive-v2':'conversation-capabilities-v1'):null,
    ...(available?{}:{code:'AUTOMATIC_FOLLOWUP_UNAVAILABLE',reason:'当前宿主未提供功能回访派发接口；习惯辅导、反馈与已验证的 Streaks 操作仍可使用。'})};
}

/** Business intentions only. Host owns the timer, durable delivery and recipient. */
export class Followups {
  constructor({repository,adapter,config,now=()=>new Date()}) {
    this.repo=repository;this.adapter=adapter;this.config=config;this.now=now;
    this.enabled=true;this.bridges=new Map();this.admissions=new Map();this.chain=Promise.resolve();
  }
  attach(bridge) {
    if(!followupCapabilities(bridge).available)return false;
    if(this.bridges.has(bridge))return;
    const dispose=bridge.registerFeature(FEATURE,{checkFollowup:input=>this.check(input),checkDelivery:input=>this.checkDelivery(input),defer:input=>this.defer(input),isPending:input=>this.isPending(input)});
    this.bridges.set(bridge,dispose);
    // Reconciliation never creates a missing task. An uncertain create is retried
    // only through the native bridge's query-and-deduplicate operation in a user turn.
    this.chain=this.chain.then(()=>this.reconcile(bridge)).catch(()=>{});
    return true;
  }
  async reconcile(bridge) {
    if(!bridge.listFeatureFollowups)return;
    const rows=await bridge.listFeatureFollowups(FEATURE);
    for(const item of this.repo.listAllFollowups()) {
      if(item.feature_id!==FEATURE||item.owner_key!==this.config.owner_key)continue;
      // Earlier cancellation in this loop may have yielded while another intent dispatched.
      const f=this.repo.getFollowup(item.owner_key,item.intent_id);
      const row=rows.find(r=>r.request.event_id===f.intent_id&&r.request.owner_key===f.owner_key);
      // v2 keeps delivery in a separate durable outbox. A completed model turn
      // must not cancel an unsent receipt on runtime disposal or restart.
      if(f.status==='processed'&&bridge.version===2&&row?.status==='active') {
        const habit=this.repo.getHabit(f.owner_key,f.habit_id);
        if(habit.lifecycle==='active'&&habit.current_plan_version===f.plan_version&&
          new Date(this.now()).getTime()-Date.parse(f.due_at)<=(this.config.maxFollowupAgeMinutes??120)*60000)continue;
      }
      if(finalStatuses.has(f.status)) {
        if(row&&row.status==='active')await bridge.cancelFeatureFollowup(FEATURE,row.id);
        continue;
      }
      // Native marks a one-shot task inactive after enqueueing it. That is not
      // proof its queued model turn has consumed the reminder. turn/end owns this.
      if(row)this.repo.updateFollowup(f.owner_key,f.intent_id,{host_task_id:row.id,status:f.status==='dispatched'?'dispatched':row.status==='active'?'scheduled':'expired'});
      else if(f.host_task_id)this.repo.updateFollowup(f.owner_key,f.intent_id,{status:f.status==='dispatched'?'dispatched':'unknown',error:'HOST_TASK_NOT_OBSERVED'});
    }
  }
  async schedule(owner,args,exec,bridge) {
    human(owner);
    if(!this.enabled)throw new Error('FEATURE_DISABLED');
    const capability=followupCapabilities(bridge);
    if(!capability.available)return {ok:false,supported:false,code:capability.code,note:capability.reason};
    if(!args.reason?.trim()||!/(Z|[+-]\d\d:\d\d)$/.test(args.due_at??''))throw new Error('REASON_AND_ABSOLUTE_TIME_REQUIRED');
    const habit=args.habit_id?this.repo.getHabit(owner.owner_key,args.habit_id):this.repo.current(owner.owner_key);
    if(!habit)throw new Error(this.repo.listHabits(owner.owner_key).length?'AMBIGUOUS_HABIT: provide habit_id':'NO_CURRENT_HABIT');
    if(Date.parse(args.due_at)<=new Date(this.now()).getTime())throw new Error('FOLLOWUP_MUST_BE_IN_FUTURE');
    const event_id=createHash('sha256').update(JSON.stringify([owner.source_event_id,habit.habit_id,'followup'])).digest('hex');
    let f=this.repo.createFollowup(owner.owner_key,habit.habit_id,{feature_id:FEATURE,event_id,reason:args.reason,due_at:args.due_at,target_session_id:owner.session_id});
    if(finalStatuses.has(f.status))return {ok:false,intent:f,note:'此回访已失效；需用户新的约定，不能重放恢复。'};
    if(f.target_session_id!==owner.session_id)throw new Error('FOLLOWUP_SESSION_MISMATCH');
    if(f.status==='scheduled')return {ok:true,intent:f,replayed:true};
    f=this.repo.updateFollowup(owner.owner_key,f.intent_id,{status:'creating'});
    try {
      const handle=await bridge.scheduleFollowup({feature_id:FEATURE,event_id:f.intent_id,habit_id:f.habit_id,plan_version:f.plan_version,due_at:f.due_at,reason:f.reason},exec);
      // Host creation can race with a plan change, pause or plugin disposal.
      // Preserve the invalidation and remember the returned handle for cancellation.
      const latest=this.repo.getFollowup(owner.owner_key,f.intent_id);
      const current=this.repo.getHabit(owner.owner_key,f.habit_id);
      if(!this.enabled||finalStatuses.has(latest.status)||current.lifecycle!=='active'||current.current_plan_version!==f.plan_version) {
        f=this.repo.updateFollowup(owner.owner_key,f.intent_id,{host_task_id:handle.task_id,status:finalStatuses.has(latest.status)?latest.status:'invalidated',invalidated_reason:latest.invalidated_reason??'state_changed_during_create'});
        try{await bridge.cancelFeatureFollowup(FEATURE,handle.task_id);}catch{} // Disabled admission still fails closed.
        return {ok:false,intent:f,host:handle,note:'回访创建期间计划或启用状态已变化；此意图已失效，不会投递。'};
      }
      const active=handle.status==='active';
      f=this.repo.updateFollowup(owner.owner_key,f.intent_id,{host_task_id:handle.task_id,status:latest.status==='dispatched'?'dispatched':active?'scheduled':'expired',error:null});
      return {ok:active,intent:f,host:handle};
    } catch(error) {
      const latest=this.repo.getFollowup(owner.owner_key,f.intent_id);
      f=this.repo.updateFollowup(owner.owner_key,f.intent_id,{status:finalStatuses.has(latest.status)||latest.status==='dispatched'?latest.status:'unknown',error:String(error.message)});
      return {ok:false,intent:f,note:'宿主创建结果未知，下次先查询关联事件，不重复创建。'};
    }
  }
  async cancelInvalidated(bridge) {await this.reconcile(bridge);}
  isPending({request,owner}) {
    if(!this.enabled||owner.owner_key!==this.config.owner_key)return false;
    try {const f=this.repo.getFollowup(owner.owner_key,request.event_id),h=this.repo.getHabit(owner.owner_key,f.habit_id);
      return ['creating','scheduled','dispatched'].includes(f.status)&&h.lifecycle==='active'&&h.current_plan_version===f.plan_version;
    }catch{return false;}
  }
  defer({request,owner,task_id}) {
    if(owner.owner_key!==this.config.owner_key)return;
    const f=this.repo.getFollowup(owner.owner_key,request.event_id);
    if(f.host_task_id===task_id&&f.status==='dispatched'){
      this.repo.updateFollowup(owner.owner_key,f.intent_id,{status:'scheduled',admission_source_event_id:null,dispatched_at:null});
      this.admissions.get(owner.session_id)?.delete(f.intent_id);
    }
  }
  async checkDelivery({request,owner,task_id}) {
    if(!this.enabled||owner.owner_key!==this.config.owner_key||request.feature_id!==FEATURE)return false;
    const valid=()=>{
      const f=this.repo.getFollowup(owner.owner_key,request.event_id);
      const h=this.repo.getHabit(owner.owner_key,f.habit_id);
      if(['invalidated','cancelled','expired'].includes(f.status)||h.lifecycle!=='active'||h.current_plan_version!==f.plan_version||
        f.plan_version!==request.plan_version||f.habit_id!==request.habit_id||f.target_session_id!==owner.session_id||
        f.host_task_id!==task_id||f.due_at!==request.due_at||f.reason!==request.reason||
        Date.parse(f.due_at)>new Date(this.now()).getTime()||new Date(this.now()).getTime()-Date.parse(f.due_at)>(this.config.maxFollowupAgeMinutes??120)*60000)return null;
      return h;
    };
    try {
      const h=valid();if(!h)return false;
      if(h.provider_binding&&this.adapter.capabilities(h.provider_binding).lifecycle_read){
        const state=await this.adapter.read(h.provider_binding,{day:habitDay(this.now(),h.timezone,h.day_start)});
        if(!['complete','incomplete'].includes(state.status))return false;
      }
      return this.enabled&&!!valid();
    } catch{return false;}
  }
  async check({request,owner,task_id}) {
    if(!this.enabled||owner.owner_key!==this.config.owner_key||request.feature_id!==FEATURE||owner.input_kind!=='machine'||!owner.source_event_id)return false;
    let f,habit;
    try {f=this.repo.getFollowup(owner.owner_key,request.event_id);habit=this.repo.getHabit(owner.owner_key,f.habit_id);}catch{return false;}
    if((f.admission_source_event_id&&f.admission_source_event_id!==owner.source_event_id)||(f.status==='dispatched'&&!f.admission_source_event_id))return false;
    if(finalStatuses.has(f.status)||habit.lifecycle!=='active'||habit.current_plan_version!==f.plan_version||
      f.plan_version!==request.plan_version||f.habit_id!==request.habit_id||f.target_session_id!==owner.session_id||
      (f.host_task_id&&f.host_task_id!==task_id)||f.due_at!==request.due_at||f.reason!==request.reason)return false;
    const lateness=new Date(this.now()).getTime()-Date.parse(f.due_at);
    if(lateness<0)return false;
    if(lateness>(this.config.maxFollowupAgeMinutes??120)*60000) {
      this.repo.updateFollowup(owner.owner_key,f.intent_id,{status:'expired'});return false;
    }
    if(habit.provider_binding&&this.adapter.capabilities(habit.provider_binding).lifecycle_read) {
      try {
        const state=await this.adapter.read(habit.provider_binding,{day:habitDay(this.now(),habit.timezone,habit.day_start)});
        if(['paused','archived'].includes(state.status)) {
          this.repo.setLifecycle(owner.owner_key,habit.habit_id,state.status);return false;
        }
        if(!['complete','incomplete'].includes(state.status))return false;
      } catch {return false;} // No ordinary reminder when required fresh state is unavailable.
    }
    // Pause/disable/plan changes may occur while the App observation is pending.
    // Recheck the persisted state after every asynchronous external read.
    const latest=this.repo.getFollowup(owner.owner_key,f.intent_id);
    const current=this.repo.getHabit(owner.owner_key,f.habit_id);
    if(!this.enabled||finalStatuses.has(latest.status)||current.lifecycle!=='active'||current.current_plan_version!==f.plan_version||
      (latest.admission_source_event_id&&latest.admission_source_event_id!==owner.source_event_id)||
      (latest.status==='dispatched'&&!latest.admission_source_event_id))return false;
    // Same native message passes gate and pre-step; another native message for
    // this intent is a potential replay after a lost scheduler acknowledgement.
    this.repo.updateFollowup(owner.owner_key,f.intent_id,{status:'dispatched',host_task_id:task_id,
      admission_source_event_id:owner.source_event_id,dispatched_at:latest.dispatched_at??new Date(this.now()).toISOString()});
    let ids=this.admissions.get(owner.session_id);if(!ids)this.admissions.set(owner.session_id,ids=new Map());ids.set(f.intent_id,owner.source_event_id);
    return true;
  }
  finished(sessionId,consumedSourceIds=[]) {
    const consumed=new Set(consumedSourceIds),admitted=this.admissions.get(sessionId);
    if(!admitted)return;
    for(const [id,sourceId] of admitted) {
      // A busy human turn can end after gate admission but before the reminder
      // is consumed. Its turn/end must not complete that queued reminder.
      if(!consumed.has(sourceId))continue;
      const f=this.repo.getFollowup(this.config.owner_key,id);
      if(f.status==='dispatched'&&f.admission_source_event_id===sourceId)
        this.repo.updateFollowup(f.owner_key,id,{status:'processed',processed_at:new Date(this.now()).toISOString()});
      admitted.delete(id);
    }
    if(!admitted.size)this.admissions.delete(sessionId);
  }
  async dispose() {
    this.enabled=false;
    await this.chain;
    if(!this.config.preserveFollowupsOnDispose)for(const f of this.repo.listAllFollowups())if(f.owner_key===this.config.owner_key&&f.feature_id===FEATURE&&!finalStatuses.has(f.status))
      this.repo.updateFollowup(f.owner_key,f.intent_id,{status:'invalidated',invalidated_reason:'plugin_disabled'});
    const cleanupErrors=[];
    for(const [bridge,unregister] of this.bridges) {
      try{await this.reconcile(bridge);}catch(error){cleanupErrors.push(String(error?.message??error));}finally{unregister();}
    }
    this.bridges.clear();
    this.admissions.clear();
    return {invalidated:true,cleanup_errors:cleanupErrors};
  }
}
