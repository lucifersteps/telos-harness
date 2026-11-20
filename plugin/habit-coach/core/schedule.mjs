// Explicit recurrence semantics: three chosen weekdays is not any three days.
export function normalizeSchedule(value) {
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('SCHEDULE_REQUIRED');
  const definitions={daily:[],weekdays:['days'],weekly_days:['count'],weekly_times:['count'],every_n_days:['interval','start_date'],month_days:['days']};
  const fields=definitions[value.kind];
  if(!fields||Object.keys(value).some(k=>!['kind',...fields].includes(k)))throw new Error('INVALID_SCHEDULE');
  const integer=(n,min,max)=>Number.isInteger(n)&&n>=min&&n<=max;
  if(value.kind==='daily')return {kind:'daily'};
  if(['weekdays','month_days'].includes(value.kind)) {
    const max=value.kind==='weekdays'?7:31;
    if(!Array.isArray(value.days)||!value.days.length||value.days.length>max||value.days.some(d=>!integer(d,1,max))||new Set(value.days).size!==value.days.length)throw new Error('INVALID_SCHEDULE_DAYS');
    if(value.kind==='weekdays'&&value.days.length===7)return {kind:'daily'};
    return {kind:value.kind,days:[...value.days].sort((a,b)=>a-b)};
  }
  if(value.kind==='weekly_days') {
    if(!integer(value.count,1,7))throw new Error('INVALID_WEEKLY_DAY_COUNT');
    return {kind:value.kind,count:value.count};
  }
  if(value.kind==='weekly_times') {
    if(!integer(value.count,1,100))throw new Error('INVALID_WEEKLY_TIMES_COUNT');
    return {kind:value.kind,count:value.count};
  }
  if(!integer(value.interval,2,60)||typeof value.start_date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value.start_date)||new Date(`${value.start_date}T12:00:00Z`).toISOString().slice(0,10)!==value.start_date)throw new Error('INVALID_INTERVAL_SCHEDULE');
  return {kind:value.kind,interval:value.interval,start_date:value.start_date};
}
export const sameSchedule=(a,b)=>JSON.stringify(normalizeSchedule(a))===JSON.stringify(normalizeSchedule(b));
export function scheduleLabel(value){
  const s=normalizeSchedule(value);
  if(s.kind==='daily')return 'daily';
  if(s.kind==='weekly_times')return `每周${s.count}次`;
  if(s.kind==='weekly_days')return `每周任意${s.count}天`;
  if(s.kind==='weekdays')return `每周${s.days.map(d=>['','一','二','三','四','五','六','日'][d]).join('、')}`;
  if(s.kind==='month_days')return `每月${s.days.join('、')}日`;
  return `从${s.start_date}起每${s.interval}天`;
}
export const scheduleSchema={type:'object',properties:{kind:{type:'string',enum:['daily','weekdays','weekly_days','weekly_times','every_n_days','month_days']},days:{type:'array',items:{type:'integer',minimum:1,maximum:31},minItems:1,maxItems:31},count:{type:'integer',minimum:1,maximum:100},interval:{type:'integer',minimum:2,maximum:60},start_date:{type:'string',pattern:'^\\d{4}-\\d{2}-\\d{2}$'}},required:['kind'],additionalProperties:false};
