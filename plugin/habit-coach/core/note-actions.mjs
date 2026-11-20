import {createHash} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
const hash=s=>createHash('sha256').update(s).digest('hex');
const fail=error=>({ok:false,app_updated:false,error});
// Bound native diagnostics, excluding note contents and temporary paths.
export function noteError(error,content=''){
  let detail=String(error?.stderr||error?.message||'Unknown native error');
  if(content)detail=detail.replaceAll(content,'[note]');
  detail=detail.replace(/\/(?:private\/)?(?:var|tmp)\/[^\s"']+/g,'[temporary file]');
  return {code:String(error?.code??error?.name??'NATIVE_ERROR').slice(0,80),detail:detail.slice(0,1200)};
}
export async function noteActions({service,owner,task,day,action,content,signal,invoke,verifyReadback}){
  const repo=service.repository,db=repo.db,id=task.task_id;
  const read=()=>invoke('notes');
  if(action==='notes')return {ok:true,app_updated:false,task,day,notes:await read()};
  const key=hash(JSON.stringify([owner.owner_key,owner.source_event_id,action,id]));
  const contentHash=hash(content),source=hash(owner.source_event_id);
  const existing=db.prepare('SELECT * FROM streaks_actions WHERE receipt=?').get(key);
  if(existing&&(existing.content_hash!==contentHash||existing.day!==day))return fail('SOURCE_EVENT_REQUEST_CONFLICT');
  if(existing?.state==='applied')return {ok:true,replayed:true,app_updated:false,task,day:existing.day};
  if(db.prepare("SELECT 1 FROM streaks_actions WHERE owner_key=? AND action=? AND json_extract(expected,'$.source_event')=? AND task_id!=?").get(owner.owner_key,action,source,id))return fail('SOURCE_EVENT_TARGET_CHANGED');
  const older=db.prepare("SELECT payload FROM external_operations WHERE owner_key=? AND status IN ('prepared','running','unknown')").all(owner.owner_key).map(r=>JSON.parse(r.payload));
  if(older.some(op=>(op.params?.task_id??op.binding?.task_id??op.binding?.target?.task_id??op.before?.task_id)===id||op.params?.name===task.name))return fail('PREVIOUS_STREAKS_WRITE_UNCONFIRMED');
  if(db.prepare("SELECT 1 FROM streaks_actions WHERE owner_key=? AND state='unknown' AND task_id!=? AND json_extract(expected,'$.task_name')=?").get(owner.owner_key,id,task.name))return fail('PREVIOUS_STREAKS_WRITE_UNCONFIRMED');
  const pendingRows=db.prepare("SELECT * FROM streaks_actions WHERE owner_key=? AND task_id=? AND state='unknown'").all(owner.owner_key,id);
  if(pendingRows.length>1)return fail('PREVIOUS_STREAKS_WRITE_UNCONFIRMED');
  const pending=pendingRows[0];
  if(pending&&(pending.action!==action||pending.day!==day||pending.content_hash!==contentHash))return fail('PREVIOUS_STREAKS_WRITE_UNCONFIRMED');
  const before=await read();
  let expected=pending?JSON.parse(pending.expected):{
    kind:'note-v2',day,mode:before===''?'onlyIfEmpty':'append',before_hash:hash(before),
    hashes:['','\n','\n\n',' '].map(s=>hash(before+s+content)),task_name:task.name,source_event:source
  };
  const confirmed=async value=>{
    const hashes=Array.isArray(expected)?expected:expected.hashes??[];
    return hashes.includes(hash(value))&&await verifyReadback(hashes);
  };
  const apply=()=>repo.transaction(()=>{
    db.prepare("UPDATE streaks_actions SET state='applied' WHERE receipt=?").run(pending?.receipt??key);
    if(pending&&pending.receipt!==key)db.prepare('INSERT INTO streaks_actions VALUES(?,?,?,?,?,?,?,?,?)').run(key,owner.owner_key,id,action,day,contentHash,'applied',JSON.stringify({...expected,source_event:source}),pending.before_digest);
  });
  if(pending&&await confirmed(before)){apply();return {ok:true,app_updated:false,reconciled:true,task,day};}
  // Only Streaks' native onlyIfEmpty operation can be repeated after ambiguity.
  // Never infer that an append failed just because a read is still empty/stale.
  if(pending&&!(expected.kind==='note-v2'&&expected.day===day&&expected.mode==='onlyIfEmpty'&&before===''))return {...fail('PREVIOUS_STREAKS_WRITE_UNCONFIRMED'),diagnostic:expected.last_error};
  signal?.throwIfAborted();
  if(!pending)db.prepare('INSERT INTO streaks_actions VALUES(?,?,?,?,?,?,?,?,?)').run(key,owner.owner_key,id,action,day,contentHash,'unknown',JSON.stringify(expected),hash(before));
  let dispatchError,lastReadError;
  try{await invoke('append_note',{content,write_mode:expected.mode});}catch(e){dispatchError=noteError(e,content);}
  for(const delay of [0,250,750]){
    try{
      if(delay)await sleep(delay,undefined,{signal});
      if(!await confirmed(await read()))continue;
      apply();return {ok:true,app_updated:true,task,action,day,...(pending||dispatchError?{reconciled:true}:{}),...(dispatchError?{diagnostic:dispatchError}:{})};
    }catch(e){lastReadError=noteError(e,content);if(signal?.aborted)break;}
  }
  expected={...expected,last_error:dispatchError??lastReadError??{code:'NOTE_READBACK_MISMATCH',detail:'Native call returned; dated readback did not match.'},attempted_at:new Date(service.now()).toISOString()};
  db.prepare('UPDATE streaks_actions SET expected=? WHERE receipt=?').run(JSON.stringify(expected),pending?.receipt??key);
  return {...fail('STREAKS_WRITE_UNCONFIRMED'),day,diagnostic:expected.last_error,retry_safe:expected.mode==='onlyIfEmpty',note:expected.mode==='onlyIfEmpty'?'重试同一条备注时工具会使用原生仅为空时写入，不重复打卡。':'追加结果未知；只回读核对，不再次追加。'};
}
