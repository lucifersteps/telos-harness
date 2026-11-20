import {backupHistory,historyRange} from '../adapters/streaks/history.mjs';
import {createHash} from 'node:crypto';
import {inventory,callAction,resolveLabel,SHORTCUT} from '../adapters/streaks/actions.mjs';
import {noteActions} from './note-actions.mjs';
import {habitDay,validDay} from './time.mjs';
import {setTimeout as sleep} from 'node:timers/promises';
import {validProgress,progress,completionConfiguration,incrementExpectation,confirmsIncrement} from './completion-progress.mjs';
const digest=s=>createHash('sha256').update(s).digest('hex');
const writes=new Set(['complete','miss','pause','resume','append_note']);
const reached=(action,state)=>({complete:state.complete,miss:state.missed,pause:state.paused,resume:!state.paused})[action];
const fail=error=>({ok:false,app_updated:false,error});
export async function taskActions(service,owner,args,invoke=callAction){
  const {action,signal}=args,repo=service.repository,adapter=service.management;
  if(args.additional_completion!==undefined&&(action!=='complete'||typeof args.additional_completion!=='boolean'))throw Error('INVALID_ADDITIONAL_COMPLETION');
  if(writes.has(action)&&(typeof owner.source_event_id!=='string'||!owner.source_event_id))throw Error('SOURCE_EVENT_REQUIRED');
  repo.assertOwner(owner.owner_key);
  if(!['list','status','history','notes',...writes].includes(action))throw Error('UNKNOWN_TASK_ACTION');
  if(writes.has(action)&&!['user','human'].includes(owner.input_kind))throw Error('HUMAN_INPUT_REQUIRED');
  if(adapter?.config?.shortcuts?.inspect?.protocol!=='streaks-backup-v2'||!adapter.capabilities().inspect)return fail('STREAKS_EXPORT_REQUIRED');
  const content=args.content;
  if(action==='append_note'?(typeof content!=='string'||!content.trim()||content.length>4000):content!==undefined)throw Error('INVALID_NOTE_CONTENT');
  const historyFields=['start','end','limit','offset'];
  if(action!=='history'&&historyFields.some(k=>args[k]!==undefined))throw Error('HISTORY_ARGUMENTS_REQUIRE_HISTORY_ACTION');
  if(action==='history'){
    if(args.day!==undefined)throw Error('HISTORY_USES_START_END_NOT_DAY');
    const cfg=adapter.config.native_completion;
    const timezone=cfg?.timezone??service.timezone,day_start=cfg?.day_start??service.day_start;
    const today=habitDay(service.now(),timezone,day_start);
    historyRange(args,today); // Reject invalid ranges before invoking any shortcut.
    const backup=await adapter.run('inspect',{}, {signal});
    return backupHistory(backup,args,{today,timezone,day_start,observed_at:new Date(service.now()).toISOString()});
  }
  const getBackup=()=>adapter.run('inspect',{}, {signal});
  const getTasks=async()=>inventory(await getBackup());
  const tasks=await getTasks();
  const selected=tasks.filter(t=>(!args.task_id||t.task_id===args.task_id)&&(!args.name||t.name===args.name));
  if(action==='list')return {ok:true,app_updated:false,tasks:selected};
  if(!args.name&&!args.task_id)return fail('SPECIFY_ONE_TASK');
  if(selected.length!==1)return {...fail(selected.length?'AMBIGUOUS_TASK':'TASK_NOT_FOUND'),candidates:selected};
  const task=selected[0],cfg=adapter.config.native_completion;
  if(task.unavailable_reason)return fail(task.unavailable_reason);
  const today=()=>habitDay(service.now(),cfg?.timezone??service.timezone,cfg?.day_start??service.day_start);
  const isNote=['notes','append_note'].includes(action);
  const requestDay=isNote?(args.day??today()):today();
  if(isNote&&!validDay(requestDay))return fail('INVALID_NOTE_DAY');
  if(!isNote&&args.day!==undefined&&args.day!==requestDay)return fail('TODAY_ONLY');
  // The lock also spans native completion from the older tool for the current habit.
  const lockKey=`streaks:${owner.owner_key}`;
  return service.serialized(lockKey,async()=>{
    const id=task.task_id;
    const fresh=await getTasks();
    if(!fresh.some(t=>t.task_id===id&&t.name===task.name))return fail('TARGET_CHANGED');
    const shortcut=adapter.config.unified_shortcut??SHORTCUT;
    let labels;
    try{labels=await invoke('labels',{shortcut},signal);}catch(e){return {...fail('STREAKS_SHORTCUT_UNAVAILABLE'),shortcut,detail:e.code??e.message};}
    const label=resolveLabel(task,fresh,labels);
    if(isNote)return noteActions({service,owner,task,day:requestDay,action,content,signal,
      verifyReadback:async hashes=>{
        const backup=await getBackup(),rows=inventory(backup);
        if(rows.filter(t=>t.name===task.name).length!==1||!rows.some(t=>t.task_id===id&&t.name===task.name))return false;
        const raw=backup.tasks.find(t=>t.id===id),notes=raw?.nt;
        if(!Array.isArray(notes))return false;
        const dated=notes.filter(n=>n.st==='N'&&n.d===Number(requestDay.replaceAll('-','')));
        if(dated.some(n=>typeof n.c?.b!=='string'))return false;
        return hashes.includes(digest(dated.map(n=>n.c.b).join('\n')));
      },invoke:(op,extra={})=>invoke(op,{label,shortcut,day:requestDay,...extra},signal)});
    const execute=(op)=>invoke(op,{label,shortcut,...(op==='append_note'?{content}:{})},signal);
    if(action==='status'||action==='notes')return {ok:true,app_updated:false,task,day:requestDay,[action]:await execute(action)};
    const journal=repo.db;
    const key=digest(JSON.stringify([owner.owner_key,owner.source_event_id,action,id]));
    const contentHash=digest(action==='complete'&&args.additional_completion?'additional_completion':content??'');
    const sourceDigest=digest(owner.source_event_id);
    const changedTarget=journal.prepare("SELECT 1 FROM streaks_actions WHERE owner_key=? AND action=? AND json_extract(expected,'$.source_event')=? AND task_id!=?").get(owner.owner_key,action,sourceDigest,id);
    if(changedTarget)return fail('SOURCE_EVENT_TARGET_CHANGED');
    const unknownNamed=journal.prepare("SELECT 1 FROM streaks_actions WHERE owner_key=? AND state='unknown' AND task_id!=? AND json_extract(expected,'$.task_name')=?").get(owner.owner_key,id,task.name);
    if(unknownNamed)return fail('PREVIOUS_STREAKS_WRITE_UNCONFIRMED');
    const existing=journal.prepare('SELECT * FROM streaks_actions WHERE receipt=?').get(key);
    if(existing&&existing.content_hash!==contentHash)return fail('SOURCE_EVENT_REQUEST_CONFLICT');
    if(existing?.state==='applied'){
      const receipt=JSON.parse(existing.expected);
      return {ok:true,replayed:true,app_updated:false,task,day:existing.day,receipt_progress:true,...(receipt?.kind==='increment'?{progress:{completed:receipt.to,total:receipt.segments,goal_complete:receipt.to===receipt.segments}}:{}),...(receipt?.progress?{progress:receipt.progress}:{})};
    }
    const olderPending=journal.prepare("SELECT payload FROM external_operations WHERE owner_key=? AND status IN ('prepared','running','unknown')").all(owner.owner_key)
      .map(row=>JSON.parse(row.payload))
      .some(op=>(op.params?.task_id??op.binding?.task_id??op.binding?.target?.task_id??op.before?.task_id)===id||op.params?.name===task.name);
    if(olderPending)return fail('PREVIOUS_STREAKS_WRITE_UNCONFIRMED');
    const pending=journal.prepare("SELECT * FROM streaks_actions WHERE owner_key=? AND task_id=? AND state='unknown'").get(owner.owner_key,id);
    const read=()=>execute(action==='append_note'?'notes':'status');
    if(pending&&(pending.action!==action||pending.day!==requestDay||pending.content_hash!==contentHash))return fail('PREVIOUS_STREAKS_WRITE_UNCONFIRMED');
    const before=await read();
    if(action!=='append_note'&&!validProgress(before))return fail('INVALID_STREAKS_PROGRESS');
    // Read the actual task after native status (which can refresh the period).
    const readTask=async()=>{
      const backup=await getBackup(),rows=inventory(backup);
      const named=rows.filter(t=>t.name===task.name);
      if(named.length!==1||named[0].task_id!==id)throw Error('TARGET_CHANGED');
      return backup.tasks.find(t=>t.id===id);
    };
    const rawBefore=action==='complete'?await readTask():null;
    const evidence=state=>action==='append_note'?digest(state):JSON.stringify(state);
    const confirmed=(state,expected,row)=>expected?.kind==='increment'?confirmsIncrement(state,row,expected):action==='append_note'?expected.includes(digest(state)):reached(action,state);
    const apply=receipt=>journal.prepare("UPDATE streaks_actions SET state='applied' WHERE receipt=?").run(receipt);
    if(pending){
      if(today()!==requestDay||!confirmed(before,JSON.parse(pending.expected),rawBefore))return fail('PREVIOUS_STREAKS_WRITE_UNCONFIRMED');
      // Commit the original receipt and this message's alias atomically: a
      // crash between them must not turn a replay into a second increment.
      repo.transaction(()=>{
        apply(pending.receipt);
        if(pending.receipt!==key)journal.prepare('INSERT INTO streaks_actions VALUES(?,?,?,?,?,?,?,?,?)').run(key,owner.owner_key,id,action,requestDay,contentHash,'applied',action==='complete'?JSON.stringify({...JSON.parse(pending.expected),source_event:sourceDigest}):pending.expected,pending.before_digest);
      });
      return {ok:true,app_updated:false,task,reconciled:true,...(action==='complete'?{progress:progress(before)}:{})};
    }
    const boundary=cfg??service;
    if(today()!==requestDay||habitDay(new Date(+new Date(service.now())+45000),boundary.timezone,boundary.day_start)!==requestDay)return fail('STREAKS_DAY_BOUNDARY');
    const save=(state,expected)=>journal.prepare('INSERT INTO streaks_actions VALUES(?,?,?,?,?,?,?,?,?)').run(key,owner.owner_key,id,action,requestDay,contentHash,state,JSON.stringify(action==='complete'?{...expected,task_name:task.name,source_event:sourceDigest}:expected),digest(evidence(before)));
    if(action==='complete'){
      try{completionConfiguration(rawBefore);}catch(e){return fail(e.message);}
      if(rawBefore.tz!==boundary.timezone)return fail('STREAKS_TASK_TIMEZONE_NOT_VERIFIED');
      if(before.complete!==(before.completed_segments===before.segments))return fail('INVALID_STREAKS_PROGRESS');
    }
    if(action!=='append_note'&&reached(action,before)){
      save('applied',action==='complete'?{kind:'noop',progress:progress(before)}:[]);
      return {ok:true,app_updated:false,already_applied:true,task,...(action==='complete'?{progress:progress(before)}:{})};
    }
    if(['miss','complete'].includes(action)&&(before.paused||before.complete||before.missed||(action==='miss'&&before.segments!==1)))return {...fail('RESULT_CONFLICT_OR_UNSUPPORTED_TASK'),status:before};
    if(action==='complete'&&!args.additional_completion){
      const done=journal.prepare("SELECT 1 FROM streaks_actions WHERE owner_key=? AND task_id=? AND action='complete' AND day=? AND state='applied'").get(owner.owner_key,id,requestDay);
      // Also notice a completion made directly in Streaks today. Only the day
      // and timestamp are used. Public exports observed t=1 for completion and
      // t=6 for a partial weekly occurrence (0/2 -> 1/2).
      const loggedToday=Array.isArray(rawBefore.log)&&rawBefore.log.some(l=>[1,6].includes(l.t)&&(l.d===Number(requestDay.replaceAll('-',''))||(typeof l.ts==='string'&&Number.isFinite(Date.parse(l.ts))&&habitDay(new Date(l.ts),boundary.timezone,boundary.day_start)===requestDay)));
      if(done||loggedToday){
        save('applied',{kind:'noop',progress:progress(before)});
        return {ok:true,app_updated:false,already_recorded_today:true,needs_additional_confirmation:true,task,progress:progress(before),note:'今天已有完成记录；没有再次累计。只有用户明确报告另一次实际完成，才传 additional_completion=true。'};
      }
    }
    let expected;
    try{expected=action==='complete'?incrementExpectation(before,rawBefore):action==='append_note'?['','\n','\n\n',' '].map(separator=>digest(before+separator+content)):[];}catch(e){return fail(e.message);}
    signal?.throwIfAborted();
    save('unknown',expected);
    let dispatchError;
    try{await execute(action);}catch(e){dispatchError=e;}
    // A timeout is never permission to send the write again. Poll reads only.
    for(const delay of [0,250,750]){
      try{
        if(delay)await sleep(delay,undefined,{signal});
        const after=await read();
        const row=await readTask();
        if(today()!==requestDay)return fail('STREAKS_WRITE_UNCONFIRMED');
        if(!confirmed(after,expected,row))continue;
        apply(key);
        return {ok:true,app_updated:true,task,action,day:requestDay,...(action==='complete'?{recorded_count:1,progress:progress(after)}:{}),...(dispatchError?{reconciled:true}:{})};
      }catch{if(signal?.aborted)break;}
    }
    return {...fail('STREAKS_WRITE_UNCONFIRMED'),note:'已尝试一次；只允许回读核对，不得再次发送完成动作。'};
  });
}
