import {setTimeout as sleep} from 'node:timers/promises';
import {inspectBackup} from '../adapters/streaks/backup.mjs';
import {habitDay} from './time.mjs';

const uuid=s=>typeof s==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s);
export function validateNativeCompletion(config) {
  if(config===undefined)return;
  if(config?.protocol!=='streaks-completed-url-v1'||typeof config.day_start!=='string'||typeof config.timezone!=='string')throw Error('INVALID_NATIVE_COMPLETION_CONFIG');
  habitDay(new Date(),config.timezone,config.day_start);
  if(config.imported_target&&(!uuid(config.imported_target.task_id)||!uuid(config.imported_target.creation_key)||!config.imported_target.name))throw Error('INVALID_IMPORTED_CREATION_RECEIPT');
}
// Only an active daily once task whose ID AND marker match its creation receipt.
export function observeCreated(backup,target,day,timezone){
  if(!uuid(target.task_id)||(!uuid(target.creation_key)&&target.selected_existing!==true))throw Error('INVALID_CREATION_RECEIPT');
  const [t]=inspectBackup(backup,{task_id:target.task_id});
  if(!t||t.creation_key!==target.creation_key||t.name!==target.name||t.schedule.kind!=='daily')throw Error('CREATED_TARGET_CHANGED');
  const row=backup.tasks.find(x=>x.id===t.task_id);
  if(row.tz!==timezone||!Array.isArray(row.log))throw Error('UNKNOWN_NATIVE_STATUS');
  const d=Number(day.replaceAll('-',''));
  if(row.log.some(l=>!l||l.t!==1||!Number.isInteger(l.d)||!Number.isFinite(Date.parse(l.ts))||l.d>d))throw Error('UNKNOWN_NATIVE_HISTORY');
  const count=row.log.filter(l=>l.d===d).length;
  if(count>1)throw Error('AMBIGUOUS_COMPLETION_COUNT');
  return {task_id:t.task_id,name:t.name,day,count,status:count?'complete':'incomplete'};
}
// Shared with the conversation context so the assistant can resolve ordinary
// descriptions without asking the user to memorize a canonical name or UUID.
export function completionTargets(adapter,habit,operations){
  const cfg=adapter?.config?.native_completion;
  if(!cfg||habit.lifecycle!=='active'||!adapter.capabilities().inspect)return [];
  const managed=habit.management_binding;
  const current=managed?.schedule?.kind==='daily'&&(managed.selected_existing===true||operations.some(o=>o.action==='streaks_create'&&o.status==='applied'&&o.operation_id===managed.creation_key&&o.after?.task_id===managed.task_id));
  const targets=current?[{...managed,current:true}]:[];
  if(cfg.imported_target&&!targets.some(t=>t.task_id===cfg.imported_target.task_id))targets.push({...cfg.imported_target,current:false});
  return targets;
}
export async function completeCreated(service,owner,habit,args){
  const {management:adapter,repository:repo}=service,cfg=adapter?.config?.native_completion;
  if(!cfg||!adapter.capabilities().inspect)return {ok:false,app_updated:false,error:'NATIVE_COMPLETION_NOT_CONFIGURED'};
  if(!['user','human'].includes(owner.input_kind))throw Error('HUMAN_INPUT_REQUIRED');
  if(habit.lifecycle!=='active')throw Error('HABIT_NOT_ACTIVE');
  if(Object.keys(args).some(k=>!['action','habit_id','task_id','name','signal'].includes(k)))throw Error('INVALID_COMPLETION_FIELDS');
  const operations=()=>repo.listOperations(owner.owner_key,habit.habit_id);
  const targets=completionTargets(adapter,habit,operations()).filter(t=>(args.task_id||args.name||t.current)&&(!args.task_id||args.task_id===t.task_id)&&(!args.name||args.name===t.name));
  if(!targets.length||new Set(targets.map(t=>t.task_id)).size!==1)throw Error('CREATED_TARGET_NOT_IDENTIFIED');
  const target=targets[0],today=()=>habitDay(service.now(),cfg.timezone,cfg.day_start);
  const read=async(day)=>observeCreated(await adapter.run('inspect',{}, {signal:args.signal}),target,day,cfg.timezone);
  const prior=operations().find(o=>o.action==='native_complete'&&o.source_event_id===owner.source_event_id);
  if(prior&&prior.params.task_id!==target.task_id)throw Error('SOURCE_EVENT_TARGET_CONFLICT');
  const day=prior?.day??today(),before=await read(day);
  const last=prior??operations().find(o=>o.action==='native_complete'&&o.day===day&&o.params.task_id===target.task_id&&['running','unknown','applied'].includes(o.status));
  if(last){
    if(before.status==='complete'&&['unknown','running'].includes(last.status))repo.updateOperation(owner.owner_key,last.operation_id,{status:'applied',after:before});
    return {ok:before.status==='complete',app_updated:false,status:before.status==='complete'?'already_complete':'unconfirmed',observation:before,replayed:true};
  }
  if(before.count)return {ok:true,app_updated:false,status:'already_complete',observation:before};
  if(operations().some(o=>['running','prepared','unknown'].includes(o.status)))throw Error('UNRESOLVED_STREAKS_OPERATION');
  args.signal?.throwIfAborted();
  if(day!==today()||day!==habitDay(new Date(+new Date(service.now())+30000),cfg.timezone,cfg.day_start))throw Error('STREAKS_DAY_BOUNDARY');
  const op=repo.prepareOperation(owner.owner_key,habit.habit_id,{source_event_id:owner.source_event_id,action:'native_complete',day,params:{task_id:target.task_id,creation_key:target.creation_key}});
  repo.updateOperation(owner.owner_key,op.operation_id,{status:'running',dispatched:true,before},{expectedStatus:'prepared'});
  try{
    // Launch Services is pinned to Streaks. No model-supplied URL, date or shell.
    await adapter.runner('/usr/bin/open',['-g','-b','com.streaksapp.streak','streaks://x-callback-url/completed/'+target.task_id],{timeout:5000,signal:args.signal});
    for(const delay of [0,250,750,1500,2500]){
      if(delay)await sleep(delay,undefined,{signal:args.signal});
      const after=await read(day);
      if(after.count===1){
        repo.updateOperation(owner.owner_key,op.operation_id,{status:'applied',after});
        return {ok:true,app_updated:true,status:'applied',before,after};
      }
    }
    throw Error('NATIVE_READBACK_UNCONFIRMED');
  }catch(e){
    repo.updateOperation(owner.owner_key,op.operation_id,{status:'unknown',error:String(e.message).slice(0,256)});
    return {ok:false,app_updated:false,status:'unknown',operation_id:op.operation_id,note:'尚未读到完成记录；再次查询只核对，不重发。'};
  }
}
