// Read the public backup export. No app database access or history writes.
import {inventory} from './actions.mjs';
import {validDay,dayOffset} from '../../core/time.mjs';

// 11.5.3.26189: matched all 1,304 exported rows against Streaks' official CSV
// on 2026-11-20. Other codes/builds remain unknown; never infer them by order.
const verifiedTypes={1:['complete','completed_manually'],2:['complete','completed_auto'],4:['skipped','skipped_auto'],5:['missed','missed_auto']};
const exportedDay=value=>{
  if(!Number.isInteger(value)||!/^\d{8}$/.test(String(value)))return null;
  const s=String(value),day=`${s.slice(0,4)}-${s.slice(4,6)}-${s.slice(6)}`;
  return validDay(day)?day:null;
};
export function historyRange(args,today){
  const end=args.end??today,start=args.start??dayOffset(end,-6),limit=args.limit??100,offset=args.offset??0;
  if(!validDay(start)||!validDay(end)||start>end||end>today)throw Error('INVALID_HISTORY_RANGE: use real habit dates, ending no later than today');
  const days=Math.round((Date.parse(end+'T12:00:00Z')-Date.parse(start+'T12:00:00Z'))/86400000)+1;
  if(days>93)throw Error('HISTORY_RANGE_TOO_LARGE: at most 93 days');
  if(!Number.isSafeInteger(limit)||limit<1||limit>500||!Number.isSafeInteger(offset)||offset<0)throw Error('INVALID_HISTORY_PAGE');
  return {start,end,days,limit,offset};
}
function entry(raw,app){
  const mapping=app==='11.5.3.26189'?verifiedTypes[raw.t]:raw.t===1?verifiedTypes[1]:null;
  const value={status:mapping?.[0]??'unknown',entry_type:mapping?.[1]??'unverified',raw_type:raw.t};
  if(typeof raw.ts==='string'&&Number.isFinite(Date.parse(raw.ts)))value.recorded_at=raw.ts;
  if(raw.ps!==undefined||raw.pe!==undefined||raw.pt!==undefined){
    const start=exportedDay(raw.ps),end=exportedDay(raw.pe);
    if(!start||!end||start>end||!['w','m','y','d'].includes(raw.pt))return {...value,status:'unknown',error:'INVALID_HISTORY_PERIOD'};
    value.period={start,end,unit:raw.pt};
  }
  return value;
}
export function backupHistory(backup,args,{today,timezone,day_start,observed_at}){
  const range=historyRange(args,today);
  const tasks=inventory(backup).filter(t=>(!args.task_id||t.task_id===args.task_id)&&(!args.name||t.name===args.name)).sort((a,b)=>a.task_id.localeCompare(b.task_id));
  if(args.name&&!args.task_id&&tasks.length>1)return {ok:false,app_updated:false,error:'AMBIGUOUS_TASK',candidates:tasks};
  if((args.task_id||args.name)&&!tasks.length)return {ok:false,app_updated:false,error:'TASK_NOT_FOUND'};
  const records=[],warnings=[];let index=0;
  for(const task of tasks){
    const raw=backup.tasks.find(t=>t.id===task.task_id),byDay=new Map();let malformed=0;
    if(Array.isArray(raw.log))for(const row of raw.log){
      const day=exportedDay(row?.d);
      if(!day||!Number.isInteger(row.t)){malformed++;continue;}
      if(day<range.start||day>range.end)continue;
      const list=byDay.get(day)??[];list.push(entry(row,backup.app));byDay.set(day,list);
    }
    if(malformed)warnings.push({task_id:task.task_id,code:'MALFORMED_HISTORY_ENTRIES',count:malformed});
    for(let day=range.start;day<=range.end;day=dayOffset(day,1),index++){
      if(index<range.offset||records.length>=range.limit)continue;
      const entries=byDay.get(day)??[],statuses=new Set(entries.map(e=>e.status));
      const periods=new Set(entries.map(e=>JSON.stringify(e.period??null)));
      const status=entries.length&&statuses.size===1&&periods.size===1?entries[0].status:'unknown';
      records.push({task_id:task.task_id,day,status,scope:entries.some(e=>e.period)?'period':'day',entries,
        ...(!entries.length?{reason:Array.isArray(raw.log)?'NO_EXPORTED_ENTRY':'HISTORY_NOT_EXPORTED'}:{}),
        ...(statuses.size>1||periods.size>1?{reason:'CONFLICTING_EXPORTED_ENTRIES'}:{})});
    }
  }
  const total=tasks.length*range.days,has_more=range.offset+records.length<total;
  return {ok:true,app_updated:false,source:'streaks_backup_export',app_version:backup.app,observed_at,timezone,day_start,
    range:{start:range.start,end:range.end,inclusive:true},tasks,records,warnings,total,offset:range.offset,limit:range.limit,has_more,
    ...(has_more?{next_offset:range.offset+records.length}:{}),
    note:'这是 Mac 上 Streaks 的记录，不等于用户实际行为或手机同步状态。没有条目与未知类型均为 unknown，不能当作未完成。period 条目描述整个周/月等周期，不是周期中每一天；不据此计算每日完成率。日期使用 App 导出的习惯日，不用记录时间重算。翻页会重新读取，请核对 observed_at。'};
}
