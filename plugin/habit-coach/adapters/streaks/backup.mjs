import {normalizeSchedule} from '../../core/schedule.mjs';
export const NATIVE_EXPORT_VERSION='11.5.2.26183';
// Existing configurations name the original verified baseline. Compatible app
// builds can change without migrating that configuration or reinstalling Shortcuts.
// Admit only inspected builds; schema and per-operation checks still apply below.
export const VERIFIED_EXPORT_VERSIONS=Object.freeze([NATIVE_EXPORT_VERSION,'11.5.3.26189']);
export const isVerifiedExportVersion=version=>VERIFIED_EXPORT_VERSIONS.includes(version);
// Some native/Health tasks omit the custom title (t) and export only their
// formatted title (tf). Prefer t when present: tf can add goal/time suffixes.
export function exportedTaskName(task) {
  return [task.t,task.tf].find(value=>typeof value==='string'&&value.trim())??null;
}
export const CREATION_MARKER='dsh-habit-coach:';
// On Streaks 11.5.2.26183 the same daily task changed typ 0 -> 1 after
// a single native completion. Do not treat typ as an immutable task kind.
// Admit only the additionally observed shape with a real completion log;
// this is configuration inspection, never proof of today's completion.
const observedOrdinaryShape=t=>t.typ===0||(t.typ===1&&Array.isArray(t.log)&&t.log.some(entry=>
  entry&&entry.t===1&&Number.isInteger(entry.d)&&/^\d{8}$/.test(String(entry.d))&&
  typeof entry.ts==='string'&&Number.isFinite(Date.parse(entry.ts))));
const uuid=s=>typeof s==='string'&&/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(s);
export function scheduleCode(schedule) {
  const s=normalizeSchedule(schedule);
  if(s.kind==='daily')return 127;
  if(s.kind!=='weekdays')throw new Error('STREAKS_SCHEDULE_NOT_VERIFIED');
  return s.days.reduce((mask,day)=>mask|(1<<(day%7)),0);
}
export function nativeCreateRequest(request) {
  if(typeof request.name!=='string'||!request.name.trim()||request.name.length>512||request.name.includes('\0')||!uuid(request.request_id))throw new Error('INVALID_NATIVE_CREATE_REQUEST');
  // Prefix dispatch in the fixed shortcut depends on this exact key order.
  return {schedule_code:scheduleCode(request.schedule),name:request.name,creation_key:CREATION_MARKER+request.request_id};
}
/** Public DataExportIntent output only. Never accesses the app's database. */
export function inspectBackup(backup,query={},appVersion=NATIVE_EXPORT_VERSION) {
  if(!isVerifiedExportVersion(appVersion)||!backup||backup.version!==2||!isVerifiedExportVersion(backup.app)||!Array.isArray(backup.tasks)||backup.tasks.length>500)throw new Error('STREAKS_BACKUP_VERSION_NOT_VERIFIED');
  const ids=new Set();
  for(const t of backup.tasks) {
    if(!t||!uuid(t.id)||ids.has(t.id)||['t','tf'].some(key=>t[key]!==undefined&&typeof t[key]!=='string'))throw new Error('INVALID_STREAKS_BACKUP_IDENTITY');
    ids.add(t.id);
  }
  return backup.tasks.filter(t=>(!query.task_id||t.id===query.task_id)&&(!query.name||exportedTaskName(t)===query.name)).map(t=>{
    const name=exportedTaskName(t);
    if(name===null)throw new Error('STREAKS_TASK_NAME_UNAVAILABLE');
    // Do not relabel negative, timed, archived or unknown task modes as supported.
    if(t.st!=='N'||t.n!==false||!observedOrdinaryShape(t)||t.fm!==0||t.fdgd!==0||t.ftpd!==1||t.tyn!=null||t.tyt!=null||!Number.isInteger(t.fdow)||t.fdow<1||t.fdow>127)throw new Error('STREAKS_EXISTING_TASK_CONFIGURATION_NOT_SUPPORTED');
    const schedule=t.fdow===127?{kind:'daily'}:{kind:'weekdays',days:[1,2,3,4,5,6,7].filter(day=>t.fdow&(1<<(day%7)))};
    const markers=(t.nt??[]).filter(n=>n.st==='P'&&typeof n.c?.b==='string'&&n.c.b.startsWith(CREATION_MARKER)).map(n=>n.c.b.slice(CREATION_MARKER.length)).filter(uuid);
    if(new Set(markers).size>1)throw new Error('AMBIGUOUS_STREAKS_CREATION_MARKER');
    return {task_id:t.id,name,kind:'positive',target:1,schedule,...(markers.length?{creation_key:markers[0]}:{})};
  });
}
