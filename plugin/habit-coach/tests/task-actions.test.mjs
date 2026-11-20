import test from 'node:test';
import assert from 'node:assert/strict';
import {Repository} from '../storage/repository.mjs';
import {HabitService} from '../core/service.mjs';
import {taskActions} from '../core/task-actions.mjs';
import {resolveLabel,parseAction} from '../adapters/streaks/actions.mjs';
const name='读一页',id='abcddcba-2222-4444-8888-123456781234';
function fixture(t,app='11.5.2.26183'){
 const repository=new Repository({path:':memory:'});repository.claimOwner('owner');t.after(()=>repository.close());
 const row={t:name,id,st:'N',n:false,typ:0,ftpd:1,fm:0,fdow:127,fdgd:0,tz:'Asia/Shanghai',typd:20261104,log:[],nt:[]};
 const mgmt={config:{shortcuts:{inspect:{protocol:'streaks-backup-v2'}}},run:async()=>({app,version:2,tasks:[row]}),capabilities:()=>({inspect:true})};
 const service=new HabitService({repository,management:mgmt,now:()=>new Date('2026-11-04T10:00:00Z')});
 const state={complete:false,missed:false,paused:false,segments:1,completed_segments:0};
 let notes='';const sent=[];
 const invoke=async(action,{label,content,write_mode,day})=>{
   if(action==='labels')return ['花 '+name];assert.equal(label,'花 '+name);
   if(action==='status')return {...state};if(action==='notes')return notes;
   sent.push(action);
   if(action==='pause'||action==='resume'){
     state.paused=action==='pause';
     row.st=state.paused?'P':'N';
   }
   if(action==='complete'){state.completed_segments++;state.complete=state.completed_segments===state.segments;}
   if(action==='miss')state.missed=true;
   if(action==='append_note'&&(write_mode!=='onlyIfEmpty'||notes==='')){notes+=(notes?'\n':'')+content;row.nt=[{st:'N',d:Number(day.replaceAll('-','')),c:{b:notes}}];}
   return true;
 };
 const run=(action,event,extra={},caller=invoke,kind='user')=>taskActions(service,{owner_key:'owner',input_kind:kind,source_event_id:event},{action,name,...extra},caller);
 return {state,row,run,sent,invoke,repository,service};
}
test('formatted-only Health task can be addressed for status but cannot be manually completed',async t=>{
 const f=fixture(t,'11.5.3.26189');delete f.row.t;f.row.tf=name;f.row.tyn='hk_bedtime';f.row.tyt=900;
 const list=await f.run('list','list');assert.equal(list.tasks[0].name,name);
 assert.equal((await f.run('status','read')).ok,true);
 const result=await f.run('complete','write');assert.equal(result.ok,false);assert.equal(result.app_updated,false);
 assert.deepEqual(f.sent,[]);
});
test('Streaks 11.5.3 lists and reads status, and verifies one note append with duplicate suppression',async t=>{
 const f=fixture(t,'11.5.3.26189');
 assert.equal((await f.run('list','list')).tasks[0].task_id,id);
 assert.equal((await f.run('status','status')).status.complete,false);
 assert.equal((await f.run('append_note','note',{content:'原文',day:'2026-11-03'})).app_updated,true);
 assert.equal((await f.run('append_note','note',{content:'原文',day:'2026-11-03'})).app_updated,false);
 assert.equal((await f.run('notes','read',{day:'2026-11-03'})).notes,'原文');
 assert.deepEqual(f.sent,['append_note']);
});
test('unbound inventory, real readback for pause/resume, and a replay cannot pause again',async t=>{
 const f=fixture(t);assert.equal((await f.run('list','1')).tasks[0].task_id,id);
 assert.equal((await f.run('pause','2')).app_updated,true);assert.equal((await f.run('resume','3')).app_updated,true);assert.equal((await f.run('pause','2')).app_updated,false);
 assert.deepEqual(f.sent,['pause','resume']);assert.equal((await f.run('status','4')).status.paused,false);
});
test('concurrent note delivery only appends once; no other notes are replaced',async t=>{
 const f=fixture(t);await f.run('append_note','first',{content:'原文'});
 const requests=await Promise.all([1,2].map(()=>f.run('append_note','second',{content:'追加'})));
 assert.equal(requests.filter(r=>r.app_updated).length,1);
 assert.equal((await f.run('notes','view')).notes,'原文\n追加');
});
test('lost write response is reconciled by readback and never re-dispatched',async t=>{
 const f=fixture(t);const lost=async(a,params)=>{const r=await f.invoke(a,params);if(a==='miss')throw Error('timeout');return r};
 assert.equal((await f.run('miss','one',{},lost)).reconciled,true);
 assert.equal((await f.run('miss','one')).replayed,true);assert.deepEqual(f.sent,['miss']);
 assert.equal((await f.run('complete','two')).error,'RESULT_CONFLICT_OR_UNSUPPORTED_TASK');
});
test('machine input, non-current dates and duplicate labels cannot write',async t=>{
 const f=fixture(t);await assert.rejects(f.run('complete','1',{},f.invoke,'machine'),/HUMAN/);
 assert.equal((await f.run('miss','1',{day:'2020-01-01'})).error,'TODAY_ONLY');
 assert.throws(()=>resolveLabel({name},[{name},{name}],['花 '+name]),/AMBIGUOUS/);
 assert.throws(()=>parseAction('status','STATUS\nwrong\n是\n否\n否\n1\n1','target'),/INVALID/);
 assert.deepEqual(f.sent,[]);
});
test('an unresolved older completion cannot be retried through the new task tool',async t=>{
 const f=fixture(t);
 f.service.setup({owner_key:'owner',session_id:'test',input_kind:'user',source_event_id:'setup'},{name:'测试'});
 const habit=f.repository.current('owner');
 const op=f.repository.prepareOperation('owner',habit.habit_id,{source_event_id:'old',action:'native_complete',params:{task_id:id}});
 f.repository.updateOperation('owner',op.operation_id,{status:'unknown'});
 assert.equal((await f.run('complete','new')).error,'PREVIOUS_STREAKS_WRITE_UNCONFIRMED');
 assert.deepEqual(f.sent,[]);
 assert.equal((await f.run('status','read')).ok,true);
});

test('weekly goal records one increment and new-message retry cannot record another occurrence',async t=>{
 const f=fixture(t);f.state.segments=2;f.row.ftpd=2;f.row.fm=6;f.row.typd=20261102;
 const r=await f.run('complete','gym-1');assert.equal(r.app_updated,true);assert.deepEqual(r.progress,{completed:1,total:2,goal_complete:false});
 assert.equal((await f.run('complete','gym-1')).replayed,true);
 const retry=await f.run('complete','please-retry');assert.equal(retry.already_recorded_today,true);assert.equal(retry.needs_additional_confirmation,true);
 assert.deepEqual(f.sent,['complete']);
 const second=await f.run('complete','gym-2',{additional_completion:true});assert.equal(second.recorded_count,1);assert.deepEqual(second.progress,{completed:2,total:2,goal_complete:true});
 assert.equal((await f.run('complete','gym-2',{additional_completion:true})).replayed,true);assert.equal(f.sent.length,2);
 assert.equal((await f.run('complete','gym-1',{additional_completion:true})).error,'SOURCE_EVENT_REQUEST_CONFLICT');
});
test('a new day in the same weekly period records one new completion, not the whole goal',async t=>{
 const f=fixture(t);f.state.segments=3;f.row.ftpd=3;f.row.fm=6;f.row.typd=20261102;
 await f.run('complete','one');f.service.now=()=>new Date('2026-11-05T10:00:00Z');
 const r=await f.run('complete','two');assert.equal(r.app_updated,true);assert.deepEqual(r.progress,{completed:2,total:3,goal_complete:false});
 assert.equal((await f.run('complete','one')).replayed,true);assert.equal(f.sent.length,2);
});
test('daily multiple occurrences, weekdays and interval counters use the same increment contract',async t=>{
 for(const config of [{ftpd:3,fm:0},{ftpd:1,fm:0,fdow:42},{ftpd:1,fm:2,fdgd:3},{ftpd:2,fm:7}]){
  const f=fixture(t);Object.assign(f.row,config);f.state.segments=config.ftpd;
  const r=await f.run('complete','one');assert.equal(r.app_updated,true);assert.equal(r.progress.completed,1);assert.equal(f.sent.length,1);
 }
});
test('a previously recorded manual completion today requires an explicit additional occurrence',async t=>{
 const f=fixture(t);f.state.segments=3;f.state.completed_segments=1;f.row.ftpd=3;f.row.log=[{t:1,d:20261104}];
 assert.equal((await f.run('complete','report')).already_recorded_today,true);assert.equal(f.sent.length,0);
 assert.equal((await f.run('complete','another',{additional_completion:true})).app_updated,true);assert.equal(f.state.completed_segments,2);
});
test('timeout after an increment is reconciled using reads without a second native completion',async t=>{
 const f=fixture(t);f.state.segments=2;f.row.ftpd=2;
 const lost=async(a,p)=>{const r=await f.invoke(a,p);if(a==='complete')throw Error('lost receipt');return r;};
 const r=await f.run('complete','one',{},lost);assert.equal(r.app_updated,true);assert.equal(r.reconciled,true);assert.equal(r.progress.completed,1);assert.deepEqual(f.sent,['complete']);
});
test('uncertain increment remains pending and a later reconciliation message is also pinned',async t=>{
 const f=fixture(t);f.state.segments=2;f.row.ftpd=2;
 const stale={...f.state};let hide=true;
 const caller=async(a,p)=>a==='status'&&hide?stale:f.invoke(a,p);
 const r=await f.run('complete','one',{},caller);assert.equal(r.error,'STREAKS_WRITE_UNCONFIRMED');assert.equal(f.sent.length,1);
 const retry=await f.run('complete','retry',{},caller);assert.equal(retry.error,'PREVIOUS_STREAKS_WRITE_UNCONFIRMED');assert.equal(f.sent.length,1);
 hide=false;assert.equal((await f.run('complete','retry',{},caller)).reconciled,true);
 assert.equal((await f.run('complete','retry',{},caller)).replayed,true);assert.equal(f.sent.length,1);
});
test('skipped counts, changed frequency, replaced IDs and period rollover never confirm or repeat a write',async t=>{
 for(const mutate of [f=>{f.state.completed_segments=2;f.state.complete=true;},f=>{f.row.ftpd=3;},f=>{f.row.id='bbcddcba-2222-4444-8888-123456781234';},f=>{f.row.typd=20261111;}]){
  const f=fixture(t);f.state.segments=2;f.row.ftpd=2;
  const caller=async(a,p)=>{const r=await f.invoke(a,p);if(a==='complete')mutate(f);return r;};
  const r=await f.run('complete','one',{},caller);assert.equal(r.error,'STREAKS_WRITE_UNCONFIRMED');assert.equal(f.sent.length,1);
  await f.run('complete','again');assert.equal(f.sent.length,1);
 }
});
test('near the 06:00 boundary, paused, missed, timed and negative tasks cannot receive an increment',async t=>{
 for(const mutate of [f=>{f.service.day_start='06:00';f.service.now=()=>new Date('2026-11-04T21:59:40Z');},f=>{f.state.paused=true;},f=>{f.state.missed=true;},f=>{f.row.tyt=60;},f=>{f.row.n=true;}]){
  const f=fixture(t);f.state.segments=2;f.row.ftpd=2;mutate(f);
  assert.equal((await f.run('complete','one')).app_updated,false);assert.equal(f.sent.length,0);
 }
});
test('concurrent copies of one message can increment only once',async t=>{
 const f=fixture(t);f.state.segments=2;f.row.ftpd=2;
 const r=await Promise.all([1,2].map(()=>f.run('complete','one')));assert.equal(r.filter(x=>x.app_updated).length,1);assert.deepEqual(f.sent,['complete']);
});
test('a changed ID cannot receive an applied source event again',async t=>{
 const f=fixture(t);f.state.segments=2;f.row.ftpd=2;
 await f.run('complete','one');f.row.id='bbcddcba-2222-4444-8888-123456781234';f.state.completed_segments=0;
 assert.equal((await f.run('complete','one')).error,'SOURCE_EVENT_TARGET_CHANGED');assert.equal(f.sent.length,1);
});
test('an unknown increment survives reopening and blocks later-day writes',async t=>{
 const f=fixture(t);f.state.segments=2;f.row.ftpd=2;
 const caller=async(a,p)=>{if(a==='complete'){f.sent.push(a);throw Error('transport unavailable');}return f.invoke(a,p);};
 await f.run('complete','one',{},caller);const snapshot=f.repository.exportData();
 const reopened=new Repository({path:':memory:'});t.after(()=>reopened.close());reopened.importData(snapshot);f.service.repository=reopened;
 f.service.now=()=>new Date('2026-11-05T10:00:00Z');
 assert.equal((await f.run('complete','later')).error,'PREVIOUS_STREAKS_WRITE_UNCONFIRMED');assert.deepEqual(f.sent,['complete']);
});
test('delayed iCloud readback only polls, and clearing the first read does not repeat the write',async t=>{
 const f=fixture(t);f.state.segments=2;f.row.ftpd=2;let staleReads=0;
 const caller=async(a,p)=>{if(a==='complete'){staleReads=1;return f.invoke(a,p);}if(a==='status'&&staleReads-->0)return {...f.state,completed_segments:0,complete:false};return f.invoke(a,p);};
 assert.equal((await f.run('complete','one',{},caller)).app_updated,true);assert.deepEqual(f.sent,['complete']);
});
test('the observed weekly partial-log type 6 prevents a duplicate report of manual completion',async t=>{
 const f=fixture(t);f.row.fm=6;f.row.ftpd=2;f.row.typd=20261102;f.state.segments=2;f.state.completed_segments=1;
 f.row.log=[{t:6,d:20261104,ps:20261102,pe:20261108,pt:'w',ts:'2026-11-04T05:45:21Z'}];
 assert.equal((await f.run('complete','reported')).already_recorded_today,true);assert.equal(f.sent.length,0);
});
test('a failed reconciliation alias rolls back the original receipt and never permits a second increment',async t=>{
 const f=fixture(t);f.state.segments=2;f.row.ftpd=2;
 const stale={...f.state};const caller=async(a,p)=>a==='status'?stale:f.invoke(a,p);
 await f.run('complete','one',{},caller);
 f.repository.db.exec("CREATE TRIGGER fail_alias BEFORE INSERT ON streaks_actions BEGIN SELECT RAISE(ABORT, 'simulated interruption'); END;");
 await assert.rejects(f.run('complete','reconcile'),/simulated interruption/);
 assert.equal(f.repository.db.prepare('SELECT state FROM streaks_actions').get().state,'unknown');
 f.repository.db.exec('DROP TRIGGER fail_alias');
 assert.equal((await f.run('complete','reconcile')).reconciled,true);
 assert.equal((await f.run('complete','reconcile')).replayed,true);assert.equal(f.sent.length,1);
});

test('notes at midnight explicitly target the preceding habit day and allow dated recovery',async t=>{
 const f=fixture(t);f.service.day_start='06:00';f.service.now=()=>new Date('2026-11-05T16:30:00Z');
 const dates=[];const caller=async(a,p)=>{if(a==='notes'||a==='append_note')dates.push(p.day);return f.invoke(a,p)};
 assert.equal((await f.run('append_note','midnight',{content:'银杏手记'},caller)).day,'2026-11-05');
 assert.ok(dates.every(d=>d==='2026-11-05'));
 assert.equal((await f.run('notes','read',{day:'2026-11-04'},caller)).day,'2026-11-04');
 assert.equal((await f.run('notes','bad',{day:'2026-02-30'})).error,'INVALID_NOTE_DAY');
 assert.equal((await f.run('append_note','midnight',{content:'银杏手记',day:'2026-11-04'})).error,'SOURCE_EVENT_REQUEST_CONFLICT');
});
test('empty-note failure retains diagnostics and retries with native onlyIfEmpty without completion',async t=>{
 const f=fixture(t);const broken=async(a,p)=>{if(a==='append_note'){assert.equal(p.write_mode,'onlyIfEmpty');throw Object.assign(Error('fail'),{code:'NATIVE_NOTE_ERROR',stderr:'Write failed'});}return f.invoke(a,p)};
 const r=await f.run('append_note','first',{content:'银杏'},broken);assert.equal(r.retry_safe,true);assert.equal(r.diagnostic.code,'NATIVE_NOTE_ERROR');
 const saved=JSON.parse(f.repository.db.prepare('SELECT expected FROM streaks_actions').get().expected);assert.equal(saved.last_error.detail,'Write failed');
 assert.equal((await f.run('append_note','retry',{content:'银杏'})).app_updated,true);
 assert.equal((await f.run('append_note','retry',{content:'银杏'})).replayed,true);
 assert.equal((await f.run('append_note','first',{content:'银杏'})).replayed,true);
 assert.deepEqual(f.sent,['append_note']);
});
test('a timeout after an actual first note is reconciled and cannot duplicate it',async t=>{
 const f=fixture(t);const lost=async(a,p)=>{const r=await f.invoke(a,p);if(a==='append_note')throw Error('timeout');return r};
 assert.equal((await f.run('append_note','first',{content:'银杏\n中文'},lost)).reconciled,true);
 assert.equal((await f.run('append_note','first',{content:'银杏\n中文'})).replayed,true);assert.deepEqual(f.sent,['append_note']);
});
test('unknown append to existing notes cannot be retried even when unchanged',async t=>{
 const f=fixture(t);await f.run('append_note','first',{content:'已有备注'});
 const broken=async(a,p)=>{if(a==='append_note')throw Error('timeout');return f.invoke(a,p)};
 const r=await f.run('append_note','second',{content:'追加'},broken);assert.equal(r.retry_safe,false);
 assert.equal((await f.run('append_note','retry',{content:'追加'})).error,'PREVIOUS_STREAKS_WRITE_UNCONFIRMED');assert.deepEqual(f.sent,['append_note']);
});

test('a native read claiming success on the wrong day cannot confirm a note write',async t=>{
 const f=fixture(t);const caller=async(a,p)=>{const r=await f.invoke(a,p);if(a==='append_note')f.row.nt[0].d=20261103;return r};
 assert.equal((await f.run('append_note','one',{content:'原文'},caller)).error,'STREAKS_WRITE_UNCONFIRMED');
 assert.equal((await f.run('append_note','retry',{content:'原文'},caller)).error,'PREVIOUS_STREAKS_WRITE_UNCONFIRMED');
 assert.deepEqual(f.sent,['append_note']);
});

test('an ambiguous empty note survives restart and recovers only once on its pinned day',async t=>{
 const f=fixture(t);const caller=async(a,p)=>{if(a==='append_note')throw Error('lost connection');return f.invoke(a,p)};
 await f.run('append_note','one',{content:'原文'},caller);
 const snapshot=f.repository.exportData();const reopened=new Repository({path:':memory:'});t.after(()=>reopened.close());reopened.importData(snapshot);f.service.repository=reopened;
 f.service.now=()=>new Date('2026-11-05T10:00:00Z');
 assert.equal((await f.run('append_note','retry',{day:'2026-11-04',content:'原文'})).app_updated,true);
 assert.equal((await f.run('append_note','retry',{day:'2026-11-04',content:'原文'})).replayed,true);
 assert.deepEqual(f.sent,['append_note']);
});
