import {createHash} from 'node:crypto';
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function validProgress(state){
  return state&&['complete','missed','paused'].every(k=>typeof state[k]==='boolean')&&
    Number.isSafeInteger(state.segments)&&state.segments>=1&&state.segments<=10000&&
    Number.isSafeInteger(state.completed_segments)&&state.completed_segments>=0&&state.completed_segments<=state.segments;
}
export const progress=state=>({completed:state.completed_segments,total:state.segments,goal_complete:state.complete});
// Frequency stays with Streaks. Freeze its configuration, not a guessed calendar
// or a local copy of its streak. typ can change after a completion; typd is the
// current period anchor for multi-segment tasks, so it is checked separately.
export function completionConfiguration(task){
  if(!task||task.n!==false||![0,1].includes(task.typ)||task.tyn!=null||task.tyt!=null||task.tyu!=null||
    !Number.isSafeInteger(task.ftpd)||task.ftpd<1||typeof task.tz!=='string')throw Error('UNSUPPORTED_COMPLETION_TASK_TYPE');
  const keys=['id','t','n','fm','fdow','ftpd','fdgd','sow','tz','ts','tyn','tyt','tyu','tys','e'];
  return hash(Object.fromEntries(keys.map(k=>[k,task[k]??null])));
}
export function incrementExpectation(state,task){
  if(!validProgress(state)||state.complete||state.missed||state.paused||state.completed_segments>=state.segments)throw Error('INVALID_COMPLETION_PROGRESS');
  if(task.ftpd!==state.segments)throw Error('STREAKS_PROGRESS_CONFIGURATION_MISMATCH');
  const config_hash=completionConfiguration(task);
  if(state.segments>1&&(!Number.isInteger(task.typd)||!/^\d{8}$/.test(String(task.typd))))throw Error('STREAKS_PERIOD_NOT_VERIFIED');
  return {version:2,kind:'increment',segments:state.segments,from:state.completed_segments,to:state.completed_segments+1,
    config_hash,period_anchor:state.segments>1?task.typd:null};
}
export function confirmsIncrement(state,task,expected){
  if(expected?.version!==2||expected.kind!=='increment'||!validProgress(state)||state.paused||state.missed||
    state.segments!==expected.segments||state.completed_segments!==expected.to||
    state.complete!==(expected.to===expected.segments))return false;
  try{return completionConfiguration(task)===expected.config_hash&&(expected.period_anchor===null||task.typd===expected.period_anchor);}catch{return false;}
}
