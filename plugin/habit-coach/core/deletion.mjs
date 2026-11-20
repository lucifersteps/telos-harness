import {sameSchedule} from './schedule.mjs';

const pending=op=>['prepared','running','unknown'].includes(op.status);
const sameTask=(task,binding)=>task.task_id===binding.task_id&&task.name===binding.name&&sameSchedule(task.schedule,binding.schedule);
const human=owner=>{if(!['human','user'].includes(owner.input_kind))throw new Error('HUMAN_INPUT_REQUIRED');};

/** Two distinct human messages: preview a fixed target, then confirm that preview.
 * No native Streaks delete bridge is enabled until the installed app supports it.
 */
export async function manageDeletion(service,owner,habit,args) {
  const repo=service.repository,adapter=service.management,{action,operation_id,signal}=args;
  human(owner);
  if(action==='prepare_delete') {
    if(!adapter.capabilities().delete)return {ok:false,app_updated:false,error:'STREAKS_DELETE_NOT_VERIFIED'};
    const operations=repo.listOperations(owner.owner_key,habit.habit_id);
    const prior=operations.find(op=>op.action==='streaks_delete'&&op.source_event_id===owner.source_event_id);
    if(prior)return deletionPreview(prior,true);
    const unresolved=operations.find(pending);
    if(unresolved)return {ok:false,app_updated:false,error:'UNRESOLVED_STREAKS_OPERATION',operation:unresolved,next_action:'reconcile'};
    const current=repo.getHabit(owner.owner_key,habit.habit_id),binding=current.management_binding;
    if(!binding)throw new Error('STREAKS_MANAGEMENT_BINDING_REQUIRED');
    if(current.lifecycle==='archived')throw new Error('ARCHIVED_HABIT');
    const before=await adapter.inspect({task_id:binding.task_id},{signal});
    if(before.length!==1||!sameTask(before[0],binding))return {ok:false,app_updated:false,error:'STREAKS_TASK_CHANGED_EXTERNALLY'};
    signal?.throwIfAborted();
    if(repo.getHabit(owner.owner_key,habit.habit_id).binding_version!==current.binding_version)throw new Error('MANAGEMENT_TARGET_CHANGED');
    const op=repo.prepareOperation(owner.owner_key,habit.habit_id,{source_event_id:owner.source_event_id,action:'streaks_delete',params:{task_id:binding.task_id,name:binding.name,schedule:binding.schedule,expires_at:new Date(service.now().getTime()+10*60*1000).toISOString()}});
    repo.updateOperation(owner.owner_key,op.operation_id,{before,dispatched:false});
    return deletionPreview(repo.getOperation(owner.owner_key,op.operation_id));
  }
  if(!operation_id)throw new Error('OPERATION_ID_REQUIRED');
  const op=repo.getOperation(owner.owner_key,operation_id);
  if(op.habit_id!==habit.habit_id||op.action!=='streaks_delete')throw new Error('OPERATION_TARGET_MISMATCH');
  if(action==='cancel_delete') {
    if(op.status!=='prepared')return {ok:false,app_updated:false,error:'DELETE_ALREADY_DISPATCHED_OR_CLOSED',operation:op};
    return {ok:true,app_updated:false,operation:repo.updateOperation(owner.owner_key,operation_id,{status:'failed',error:'DELETE_CANCELLED',dispatched:false})};
  }
  if(op.status!=='prepared') {
    if(['running','unknown'].includes(op.status))return reconcileDeletion(service,owner,op,{signal});
    return {ok:op.status==='applied',app_updated:op.status==='applied',operation:op,replayed:true};
  }
  if(owner.source_event_id===op.source_event_id)throw new Error('DELETE_REQUIRES_NEW_HUMAN_CONFIRMATION');
  const expiresAt=Date.parse(op.params.expires_at);
  if(!Number.isFinite(expiresAt)||expiresAt<=service.now().getTime())return fail('DELETE_CONFIRMATION_EXPIRED');
  if(!adapter.capabilities().delete)return {ok:false,app_updated:false,error:'STREAKS_DELETE_NOT_VERIFIED'};
  const current=repo.getHabit(owner.owner_key,habit.habit_id);
  if(current.binding_version!==op.binding_version||!current.management_binding||!sameTask(current.management_binding,op.params)||current.lifecycle==='archived')return fail('DELETE_TARGET_CHANGED');
  const before=await adapter.inspect({task_id:op.params.task_id},{signal});
  if(before.length!==1||!sameTask(before[0],op.params))return fail('DELETE_TARGET_CHANGED_EXTERNALLY');
  // Verify the bridge can independently prove presence before a destructive write.
  if(await adapter.exists(op.params.task_id,{signal})!==true)return fail('DELETE_TARGET_PRESENCE_UNCONFIRMED');
  signal?.throwIfAborted();
  if(repo.getHabit(owner.owner_key,habit.habit_id).binding_version!==op.binding_version)return fail('DELETE_TARGET_CHANGED');
  repo.transaction(()=>{
    repo.appendEvent(owner.owner_key,habit.habit_id,{source_event_id:owner.source_event_id,session_id:owner.session_id,kind:'decision',data:{action:'confirm_streaks_delete',operation_id,task_id:op.params.task_id}});
    repo.updateOperation(owner.owner_key,operation_id,{status:'running',dispatched:true},{expectedStatus:'prepared'});
  });
  try {
    const receipt=await adapter.write('delete',{task_id:op.params.task_id,request_id:op.operation_id},{signal});
    if(receipt.task_id!==op.params.task_id||receipt.deleted!==true)throw new Error('DELETION_RECEIPT_UNCONFIRMED');
    repo.updateOperation(owner.owner_key,operation_id,{after:receipt});
  }catch(error) {
    const unknown=repo.updateOperation(owner.owner_key,operation_id,{status:'unknown',error:String(error?.message??error).slice(0,1024)});
    return {ok:false,app_updated:false,operation:unknown,next_action:'reconcile'};
  }
  return reconcileDeletion(service,owner,repo.getOperation(owner.owner_key,operation_id),{signal});

  function fail(error) {
    return {ok:false,app_updated:false,operation:repo.updateOperation(owner.owner_key,operation_id,{status:'failed',dispatched:false,error})};
  }
}

function deletionPreview(op,replayed=false) {
  return {ok:op.status==='prepared',app_updated:false,operation:op,replayed,requires_confirmation:op.status==='prepared',
    confirmation:op.status==='prepared'?{operation_id:op.operation_id,task_id:op.params.task_id,name:op.params.name,schedule:op.params.schedule,expires_at:op.params.expires_at,
      consequence:'将删除此 Streaks 任务及其历史记录，可能无法恢复；本地辅导记录保留，辅导暂停。请展示具体目标，等待用户下一条明确确认消息。'}:null};
}

export async function reconcileDeletion(service,owner,op,{signal}={}) {
  if(op.status==='prepared')return deletionPreview(op,true); // Reconciliation never dispatches a prepared delete.
  if(!['running','unknown'].includes(op.status))return {ok:op.status==='applied',app_updated:op.status==='applied',operation:op,replayed:true};
  const repo=service.repository;
  try {
    const exists=await service.management.exists(op.params.task_id,{signal});
    if(exists!==false)throw new Error('DELETION_NOT_OBSERVED');
    // An empty list alone cannot attribute an uncertain delete to this request.
    if(op.after?.deleted!==true||op.after.task_id!==op.params.task_id)return {ok:false,app_updated:false,operation:op,target_absent:true,next_action:'reconcile',note:'目标已不在完整清单中，但缺少删除回执；保留未知记录，不再次执行删除。'};
    return repo.transaction(()=>{
      const current=repo.getHabit(owner.owner_key,op.habit_id);
      const detached=current.binding_version===op.binding_version&&current.management_binding?.task_id===op.params.task_id;
      if(detached)repo.detachDeletedTask(owner.owner_key,op.habit_id);
      const done=repo.updateOperation(owner.owner_key,op.operation_id,{status:'applied',after:{task_id:op.params.task_id,deleted:true,absence_verified:true},error:null,reconciled_at:repo.timestamp()});
      return {ok:true,app_updated:true,operation:done,detached,note:'删除回执与完整任务清单已核对；保留本地辅导记录。'};
    });
  }catch(error) {
    const unknown=repo.updateOperation(owner.owner_key,op.operation_id,{status:'unknown',error:String(error?.message??error).slice(0,1024)});
    return {ok:false,app_updated:false,operation:unknown,next_action:'reconcile'};
  }
}
