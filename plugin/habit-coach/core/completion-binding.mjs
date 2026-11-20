import {habitDay} from './time.mjs';

export function validateCompletionConfig(config) {
  if(config===undefined)return;
  if(!config||config.version!==1||!config.shortcuts||Object.keys(config.shortcuts).some(k=>!['read','complete'].includes(k)))throw new Error('INVALID_COMPLETION_CONFIG');
  for(const action of ['read','complete']) {
    const s=config.shortcuts[action];
    if(!s||typeof s.name!=='string'||!s.name.trim()||s.name.length>512||s.name.startsWith('-')||s.name.includes('\0')||typeof s.verified!=='boolean'||typeof s.unattended!=='boolean'||s.input!=='json-v1'||s.date!=='today'||s.output!==(action==='read'?'json-v1':'none'))throw new Error('INVALID_COMPLETION_SHORTCUT');
  }
}

/** Installation supplies a verified ID-aware bridge; a tool call cannot certify one. */
export async function bindCompletion(service,owner,habit,{signal}={}) {
  const repo=service.repository,config=service.completionConfig;
  if(!config)return {ok:false,app_updated:false,error:'STREAKS_COMPLETION_NOT_CONFIGURED'};
  const current=repo.getHabit(owner.owner_key,habit.habit_id),task=current.management_binding;
  if(current.lifecycle!=='active')throw new Error('HABIT_NOT_ACTIVE');
  if(!task)throw new Error('STREAKS_MANAGEMENT_BINDING_REQUIRED');
  if(task.schedule.kind!=='daily')return {ok:false,app_updated:false,error:'STREAKS_COMPLETION_SCHEDULE_NOT_VERIFIED'};
  if(current.onboarding?.day_start_confirmed!==true)return {ok:false,app_updated:false,error:'STREAKS_DAY_START_NOT_CONFIRMED'};
  if(repo.listOperations(owner.owner_key,habit.habit_id).some(op=>['prepared','running','unknown'].includes(op.status)))return {ok:false,app_updated:false,error:'UNRESOLVED_STREAKS_OPERATION'};
  const prior=repo.events(owner.owner_key,habit.habit_id,100000).find(e=>e.source_event_id===owner.source_event_id&&e.data?.action==='bind_completion');
  if(prior)return {ok:true,app_updated:false,replayed:true,completion_verified:!!current.provider_binding};
  const binding={version:1,timezone:current.timezone,day_start:current.day_start,target:{task_id:task.task_id,name:task.name,kind:task.kind,target:task.target,frequency:'daily'},shortcuts:structuredClone(config.shortcuts)};
  if(!service.adapter.capabilities(binding).complete)return {ok:false,app_updated:false,error:'COMPLETE_CAPABILITY_NOT_VERIFIED'};
  const observation=await service.adapter.read(binding,{day:habitDay(service.now(),current.timezone,current.day_start),signal});
  signal?.throwIfAborted();
  return repo.transaction(()=>{
    const fresh=repo.getHabit(owner.owner_key,habit.habit_id);
    if(fresh.binding_version!==current.binding_version||fresh.lifecycle!=='active'||fresh.day_start!==current.day_start)throw new Error('MANAGEMENT_TARGET_CHANGED');
    repo.setBinding(owner.owner_key,habit.habit_id,binding);
    repo.appendEvent(owner.owner_key,habit.habit_id,{source_event_id:owner.source_event_id,session_id:owner.session_id,kind:'decision',data:{action:'bind_completion',task_id:task.task_id}});
    return {ok:true,app_updated:false,completion_verified:true,observation,note:'仅通过已验证的读取接口核对并关联；尚未打卡。'};
  });
}
