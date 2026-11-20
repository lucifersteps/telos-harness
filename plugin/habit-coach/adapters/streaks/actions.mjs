import {mkdtemp,writeFile,readFile,stat,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {isVerifiedExportVersion,exportedTaskName} from './backup.mjs';
import {validDay} from '../../core/time.mjs';
import {runShortcutFile} from './transport.mjs';

export const SHORTCUT='Telos-Streaks-Actions-v1';
export const UNIFIED_SHORTCUT='Telos-Streaks';
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export function inventory(backup){
  if(!isVerifiedExportVersion(backup?.app)||backup.version!==2||!Array.isArray(backup.tasks)||backup.tasks.length>500)throw Error('UNVERIFIED_STREAKS_EXPORT');
  const seen=new Set();
  for(const t of backup.tasks){
    if(!t||!uuid.test(t.id)||seen.has(t.id)||['t','tf'].some(key=>t[key]!==undefined&&typeof t[key]!=='string'))throw Error('INVALID_STREAKS_INVENTORY');
    seen.add(t.id);
  }
  // Pausing changes the backup state to P. Keep paused tasks addressable so
  // the write can be verified and a later resume can resolve the same ID.
  return backup.tasks.filter(t=>['N','P'].includes(t.st)).map(t=>{
    const name=exportedTaskName(t);
    return {task_id:t.id,name,...(name===null?{unavailable_reason:'STREAKS_TASK_NAME_UNAVAILABLE'}:{})};
  });
}
function bool(s){
  if(['true','yes','1','是'].includes(s.toLowerCase()))return true;
  if(['false','no','0','否'].includes(s.toLowerCase()))return false;
  throw Error('UNRECOGNIZED_STREAKS_BOOLEAN');
}
export function parseAction(action,raw,label,day){
  if(action==='notes'&&validDay(day)&&raw.startsWith(`NOTES2\n${day}\n`))return raw.slice(8+day.length);
  if(action==='notes'&&day!==undefined)throw Error('STREAKS_NOTE_BRIDGE_UPGRADE_REQUIRED');
  if(action==='append_note'&&day!==undefined){if(raw===`SENT2\n${day}`)return true;throw Error('STREAKS_NOTE_BRIDGE_UPGRADE_REQUIRED');}
  if(action==='labels'&&raw.startsWith('LABELS\n'))return raw.slice(7).split('\n').filter(Boolean);
  if(action==='notes'&&(raw==='NOTES'||raw.startsWith('NOTES\n')))return raw.slice(6);
  if(action==='status'){
    const [header,title,complete,missed,paused,total,done,...rest]=raw.split('\n');
    if(header!=='STATUS'||rest.length||title!==label||!/^\d+$/.test(total)||!/^\d+$/.test(done))throw Error('INVALID_STREAKS_STATUS');
    return {complete:bool(complete),missed:bool(missed),paused:bool(paused),segments:Number(total),completed_segments:Number(done)};
  }
  if(raw==='SENT'&&['complete','miss','pause','resume','append_note'].includes(action))return true;
  throw Error('SHORTCUT_DID_NOT_CONFIRM_ACTION');
}
export async function callAction(action,{label='',content='',day,write_mode='append',shortcut=SHORTCUT}={},signal,runner=runShortcutFile){
  if(![SHORTCUT,UNIFIED_SHORTCUT].includes(shortcut))throw Error('INVALID_STREAKS_SHORTCUT');
  const isNote=['notes','append_note'].includes(action);
  if(isNote&&!validDay(day))throw Error('INVALID_NOTE_DAY');
  if(isNote&&!['append','onlyIfEmpty'].includes(write_mode))throw Error('INVALID_NOTE_WRITE_MODE');
  const dir=await mkdtemp(join(tmpdir(),'telos-streaks-action-'));
  try{
    const input=join(dir,'input.txt'),output=join(dir,'out');
    await writeFile(input,JSON.stringify({action:isNote?`${action}_v2`:action,label,content,...(isNote?{day,write_mode}:{})}),{mode:0o600});
    await runner('/usr/bin/shortcuts',['run',shortcut,'-i',input,'-o',output],{timeout:action==='append_note'?60000:20000,signal,maxBuffer:65536});
    if((await stat(output)).size>1024*1024)throw Error('SHORTCUT_OUTPUT_TOO_LARGE');
    return parseAction(action,(await readFile(output,'utf8')).replace(/\r\n/g,'\n'),label,day);
  }finally{await rm(dir,{recursive:true,force:true});}
}
export function resolveLabel(task,tasks,labels){
  // Streaks may include the icon initials in front of the title. A suffix shared
  // by two inventory rows or two native entities is unsafe even with an input ID.
  const matches=(label,name)=>typeof name==='string'&&!!name.trim()&&(label===name||label.endsWith(' '+name));
  const hits=labels.filter(label=>matches(label,task.name));
  if(hits.length!==1||tasks.filter(t=>matches(hits[0],t.name)).length!==1||tasks.some(t=>/[\r\n]/.test(t.name)))throw Error('AMBIGUOUS_NATIVE_TASK_LABEL');
  return hits[0];
}
