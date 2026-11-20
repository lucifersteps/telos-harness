import {completeCreated} from './native-completion.mjs';
import {normalizeSchedule,sameSchedule} from './schedule.mjs';
import {taskObservation} from '../adapters/streaks/management.mjs';
import {manageDeletion,reconcileDeletion} from './deletion.mjs';
import {bindCompletion} from './completion-binding.mjs';
const unresolved=op=>['prepared','running','unknown'].includes(op.status);
const matches=(task,request)=>task.name===request.name&&sameSchedule(task.schedule,request.schedule);
const errorText=error=>`${typeof error?.code==='string'?error.code+': ':''}${String(error?.message??error)}`.slice(0,1024);

export async function manageStreaks(service,owner,args={}) {
  const {action='inspect',schedule,operation_id,signal}=args;
  const repo=service.repository,adapter=service.management;
  let habitId=args.habit_id;
  if(!habitId&&action==='create'&&args.name){
    const pinned=repo.sourceHabit(owner.owner_key,owner.source_event_id);
    const existing=pinned?repo.getHabit(owner.owner_key,pinned):repo.namedHabit(owner.owner_key,args.name);
    if(existing&&existing.name!==args.name)throw Error('SOURCE_EVENT_REQUEST_CONFLICT');
    habitId=existing?.habit_id??service.setup(owner,{action:'create',name:args.name,schedule}).habit.habit_id;
  }
  if(!habitId&&action==='reconcile'&&operation_id)habitId=repo.getOperation(owner.owner_key,operation_id).habit_id;
  if(!habitId&&action==='complete_created'&&(args.task_id||args.name)){
    const candidates=repo.listHabits(owner.owner_key).filter(h=>h.management_binding&&(!args.task_id||h.management_binding.task_id===args.task_id)&&(!args.name||h.management_binding.name===args.name));
    if(candidates.length>1)throw Error('AMBIGUOUS_HABIT: provide habit_id');
    habitId=candidates[0]?.habit_id;
  }
  const habit=service.habit(owner,habitId);
  if(action==='complete_created')return service.serialized(`streaks:${owner.owner_key}`,()=>completeCreated(service,owner,service.habit(owner,habit.habit_id),args));
  if(!['inspect','bind','bind_completion','create','update','prepare_delete','delete','cancel_delete','reconcile'].includes(action))throw new Error('INVALID_MANAGEMENT_ACTION');
  if(!adapter)return {ok:false,app_updated:false,error:'STREAKS_MANAGEMENT_NOT_CONFIGURED'};
  const capabilities=adapter.capabilities();
  if(action==='inspect') {
    if(!capabilities.inspect)return {ok:false,app_updated:false,capabilities};
    const query=args.name?{name:args.name}:habit.management_binding?{task_id:habit.management_binding.task_id}:{name:habit.name};
    return {ok:true,app_updated:false,capabilities,tasks:await adapter.inspect(query,{signal})};
  }
  return service.serialized(`streaks:${owner.owner_key}`,async()=>{
    if(['prepare_delete','delete','cancel_delete'].includes(action))return manageDeletion(service,owner,habit,args);
    if(action==='reconcile') {
      if(!operation_id)throw new Error('OPERATION_ID_REQUIRED');
      const op=repo.getOperation(owner.owner_key,operation_id);
      if(op.habit_id!==habit.habit_id||!op.action.startsWith('streaks_'))throw new Error('OPERATION_TARGET_MISMATCH');
      if(op.action==='streaks_delete')return reconcileDeletion(service,owner,op,{signal});
      if(op.status==='prepared') {
        const stopped=repo.updateOperation(owner.owner_key,op.operation_id,{status:'failed',dispatched:false,error:'INTERRUPTED_BEFORE_DISPATCH'});
        return {ok:false,app_updated:false,operation:stopped,note:'原操作未派发；已结束该意图，可根据用户的新请求重新准备。'};
      }
      if(!['running','unknown'].includes(op.status))return {ok:op.status==='applied',operation:op,replayed:true,app_updated:op.status==='applied'};
      return reconcileManagement(service,owner,op,{signal});
    }
    if(!['user','human'].includes(owner.input_kind))throw new Error('HUMAN_INPUT_REQUIRED');
    if(action==='bind_completion')return bindCompletion(service,owner,habit,args);
    const current=repo.getHabit(owner.owner_key,habit.habit_id);
    if(action==='bind') {
      if(!capabilities.inspect)return {ok:false,app_updated:false,error:'STREAKS_MANAGEMENT_NOT_VERIFIED'};
      const selectedName=args.name??current.onboarding?.streaks_task_name??current.name;
      if(!args.task_id&&!args.name)throw new Error('TASK_ID_REQUIRED');
      const prior=repo.events(owner.owner_key,habit.habit_id,100000).find(e=>e.source_event_id===owner.source_event_id&&e.data?.action==='bind_streaks');
      if(prior) {
        if((args.task_id&&prior.data.task.task_id!==args.task_id)||(args.name&&prior.data.task.name!==args.name))throw new Error('SOURCE_EVENT_REQUEST_CONFLICT');
        return {ok:true,app_updated:false,replayed:true,task:prior.data.task,completion_verified:false};
      }
      if(repo.listOperations(owner.owner_key,habit.habit_id).some(unresolved))return {ok:false,app_updated:false,error:'UNRESOLVED_STREAKS_OPERATION'};
      if(current.lifecycle!=='active')throw new Error('HABIT_NOT_ACTIVE');
      const tasks=await adapter.inspect(args.task_id?{task_id:args.task_id}:{name:selectedName},{signal});
      if(!args.task_id&&tasks.length!==1)return {ok:false,app_updated:false,error:tasks.length?'AMBIGUOUS_STREAKS_NAME':'STREAKS_TASK_NOT_FOUND',tasks};
      const boundId=current.management_binding?.task_id??current.provider_binding?.target?.task_id;
      if(boundId&&tasks.length===1&&boundId!==tasks[0].task_id)throw Error('CURRENT_TARGET_ALREADY_BOUND');
      if(tasks.length!==1||(args.task_id&&tasks[0].task_id!==args.task_id)||tasks[0].name!==selectedName)throw new Error('SELECTED_STREAKS_TASK_NOT_CONFIRMED');
      const task=taskObservation(tasks[0]);
      signal?.throwIfAborted();
      return repo.transaction(()=>{
        const fresh=repo.getHabit(owner.owner_key,habit.habit_id);
        if(fresh.binding_version!==current.binding_version||fresh.lifecycle!=='active'||fresh.name!==current.name)throw new Error('MANAGEMENT_TARGET_CHANGED');
        repo.setManagementBinding(owner.owner_key,habit.habit_id,task,{selected:true});
        repo.appendEvent(owner.owner_key,habit.habit_id,{source_event_id:owner.source_event_id,session_id:owner.session_id,kind:'decision',data:{action:'bind_streaks',task}});
        return {ok:true,app_updated:false,bound:true,task,completion_verified:false};
      });
    }
    if(action==='update'&&args.name===undefined&&schedule===undefined)throw new Error('UPDATE_FIELDS_REQUIRED');
    const operations=repo.listOperations(owner.owner_key,habit.habit_id);
    const previous=operations.find(op=>op.source_event_id===owner.source_event_id&&op.action===`streaks_${action}`);
    const request={name:args.name??previous?.params.name??current.name,schedule:normalizeSchedule(schedule??(action==='update'?(previous?.params.schedule??current.management_binding?.schedule):undefined))};
    if(typeof request.name!=='string'||!request.name.trim()||request.name.length>512||request.name.includes('\0'))throw new Error('INVALID_TASK_NAME');
    if(previous) {
      if(!matches(request,previous.params))throw new Error('SOURCE_EVENT_REQUEST_CONFLICT');
      // No automatic re-dispatch, including failed and interrupted writes.
      return {ok:previous.status==='applied',operation:previous,replayed:true,app_updated:previous.status==='applied',next_action:['running','unknown'].includes(previous.status)?'reconcile':null};
    }
    const pending=operations.find(unresolved);
    if(pending)return {ok:false,app_updated:false,error:'UNRESOLVED_STREAKS_OPERATION',operation:pending,next_action:'reconcile'};
    if(action==='create'&&request.name!==current.name)throw Error('HABIT_NAME_TARGET_MISMATCH: create a separate local habit first');
    if(action==='create'){
      current.requested_schedule=request.schedule;
      repo.saveHabit(current);
    }
    if(!capabilities[action]||!capabilities.schedules.includes(request.schedule.kind))return {ok:false,app_updated:false,error:'STREAKS_SCHEDULE_OR_ACTION_NOT_VERIFIED',capabilities,habit_id:habit.habit_id,requested_schedule:request.schedule,local_saved:action==='create',note:'所请求频次尚未通过 Streaks 后台接口验证。仅保存本地目标，不创建每日替代任务、不修改其他习惯。'};
    if(current.lifecycle!=='active')throw new Error('HABIT_NOT_ACTIVE');
    if(action==='create'&&(current.management_binding||current.provider_binding))throw new Error('STREAKS_TASK_ALREADY_BOUND');
    if(action==='update'&&!current.management_binding)throw new Error('STREAKS_MANAGEMENT_BINDING_REQUIRED');
    if(action==='update')request.task_id=current.management_binding.task_id;
    const before=await adapter.inspect(action==='create'?{name:request.name}:{task_id:request.task_id},{signal});
    if(action==='create'&&before.length)return {ok:false,app_updated:false,error:'STREAKS_TASK_ALREADY_EXISTS',tasks:before};
    if(action==='update'&&(before.length!==1||!matches(before[0],current.management_binding)))return {ok:false,app_updated:false,error:'STREAKS_TASK_CHANGED_EXTERNALLY',tasks:before};
    signal?.throwIfAborted();
    const fresh=repo.getHabit(owner.owner_key,habit.habit_id);
    if(fresh.lifecycle!=='active'||fresh.binding_version!==current.binding_version)throw new Error('MANAGEMENT_TARGET_CHANGED');
    const op=repo.prepareOperation(owner.owner_key,habit.habit_id,{source_event_id:owner.source_event_id,action:`streaks_${action}`,params:request});
    repo.updateOperation(owner.owner_key,op.operation_id,{status:'running',before,dispatched:true},{expectedStatus:'prepared'});
    let receipt;
    try {
      receipt=await adapter.write(action,{...request,request_id:op.operation_id},{signal});
      if(action==='update'&&receipt.task_id!==request.task_id)throw new Error('MANAGEMENT_RECEIPT_TARGET_MISMATCH');
      repo.updateOperation(owner.owner_key,op.operation_id,{after:{task_id:receipt.task_id}});
    }catch(error) {
      const unknown=repo.updateOperation(owner.owner_key,op.operation_id,{status:'unknown',error:errorText(error)});
      return {ok:false,app_updated:false,operation:unknown,next_action:'reconcile',note:'结果未知；可能等待首次授权或已发生写入。先只读核对，不重复创建或更新。'};
    }
    return reconcileManagement(service,owner,repo.getOperation(owner.owner_key,op.operation_id),{signal});
  });
}

async function reconcileManagement(service,owner,op,{signal}) {
  const repo=service.repository,adapter=service.management;
  try {
    const id=op.params.task_id??op.after?.task_id;
    const tasks=(await adapter.inspect(id?{task_id:id}:{name:op.params.name,request_id:op.operation_id},{signal})).map(taskObservation);
    const found=tasks.filter(t=>matches(t,op.params)&&(id?t.task_id===id:t.creation_key===op.operation_id));
    if(found.length!==1)throw new Error('STREAKS_CONFIGURATION_NOT_CONFIRMED');
    const after=found[0];
    return repo.transaction(()=>{
      const current=repo.getHabit(owner.owner_key,op.habit_id);
      const canBind=current.binding_version===op.binding_version&&current.lifecycle==='active';
      if(canBind)repo.setManagementBinding(owner.owner_key,op.habit_id,after);
      const done=repo.updateOperation(owner.owner_key,op.operation_id,{status:'applied',after,error:null,reconciled_at:repo.timestamp()});
      return {ok:true,app_updated:true,operation:done,bound:canBind,task:after,completion_verified:false,note:canBind?'已核对名称、频次和真实任务标识并关联。打卡能力需独立验证。':'已核对原操作结果；当前绑定或状态已变更，因此没有覆盖当前关联。'};
    });
  }catch(error) {
    const unknown=repo.updateOperation(owner.owner_key,op.operation_id,{status:'unknown',error:errorText(error)});
    return {ok:false,app_updated:false,operation:unknown,next_action:'reconcile',note:'尚未核对到目标名称和频次；保留未知状态，不重复写入。'};
  }
}
