import test from 'node:test';
import assert from 'node:assert/strict';
import {backupHistory,historyRange} from '../adapters/streaks/history.mjs';
import {taskActions} from '../core/task-actions.mjs';
import {Repository} from '../storage/repository.mjs';
import {HabitService} from '../core/service.mjs';
const id='aaaaaaaa-2222-4444-8888-123456781234',other='bbbbbbbb-2222-4444-8888-123456781234';
const context={today:'2026-11-20',timezone:'Asia/Shanghai',day_start:'06:00',observed_at:'2026-11-20T10:00:00Z'};
const row=(extra={})=>({id,t:'读一页',st:'N',n:false,typ:0,log:[],...extra});
const backup=(tasks=[row()])=>({app:'11.5.3.26189',version:2,tasks});
const range={start:'2026-11-14',end:'2026-11-20'};

test('verified CSV mappings preserve automatic/manual completions, skips, misses and unknown days',()=>{
 const data=backup([row({log:[{d:20261114,t:1},{d:20261115,t:2},{d:20261116,t:4},{d:20261117,t:5},{d:20261118,t:999},{d:20261119,t:6}]})]);
 const result=backupHistory(data,range,context);
 assert.deepEqual(result.records.map(r=>r.status),['complete','complete','skipped','missed','unknown','unknown','unknown']);
 assert.equal(result.records[1].entries[0].entry_type,'completed_auto');
 assert.equal(result.records.at(-1).reason,'NO_EXPORTED_ENTRY');
 assert.equal(result.app_updated,false);
});
test('period results stay on their exported day and do not mark every day missed',()=>{
 const result=backupHistory(backup([row({log:[{d:20261115,t:5,ps:20261109,pe:20261115,pt:'w'}]})]),range,context);
 assert.equal(result.records.filter(r=>r.status==='missed').length,1);
 assert.equal(result.records[1].scope,'period');assert.equal(result.records[1].entries[0].period.start,'2026-11-09');
});
test('exported habit dates take priority over timestamp; conflicts never collapse into completion',()=>{
 const result=backupHistory(backup([row({n:true,log:[{d:20261119,t:2,ts:'2026-11-20T02:00:00Z'},{d:20261120,t:1},{d:20261120,t:5}]})]),range,context);
 assert.equal(result.records[5].status,'complete');assert.equal(result.records[6].status,'unknown');
 assert.equal(result.records[6].reason,'CONFLICTING_EXPORTED_ENTRIES');
});
test('invalid dates and log shapes preserve missing evidence and diagnostics',()=>{
 const result=backupHistory(backup([row({log:[{d:20260230,t:1},null,{d:20261120,t:'1'}]}),row({id:other,log:null})]),{start:'2026-11-20',end:'2026-11-20'},context);
 assert.equal(result.warnings[0].count,3);assert.equal(result.records[0].status,'unknown');
 assert.equal(result.records[1].reason,'HISTORY_NOT_EXPORTED');
});
test('stable IDs and pagination isolate tasks; duplicate names require selection',()=>{
 const data=backup([row({id:other,st:'P'}),row(),row({id:'cccccccc-2222-4444-8888-123456781234',st:'A'})]);
 assert.equal(backupHistory(data,{...range,name:'读一页'},context).error,'AMBIGUOUS_TASK');
 const first=backupHistory(data,{...range,limit:8},context),last=backupHistory(data,{...range,limit:8,offset:first.next_offset},context);
 assert.equal(first.total,14);assert.equal(first.records.length+last.records.length,14);assert.equal(last.has_more,false);
 assert.equal(backupHistory(data,{...range,task_id:other},context).tasks.length,1);
 assert.equal(backupHistory(data,{...range,task_id:'missing'},context).error,'TASK_NOT_FOUND');
});
test('bounds reject future/invalid dates, large ranges and invalid pagination',()=>{
 for(const args of [{end:'2026-11-21'},{start:'2026-02-30'},{start:'2020-01-01'}, {limit:501},{offset:-1}])assert.throws(()=>historyRange(args,context.today));
 assert.equal(historyRange({},context.today).start,'2026-11-14');
});
test('unverified builds are rejected and unverified legacy type mappings stay unknown',()=>{
 assert.throws(()=>backupHistory({...backup(),app:'99.0'},range,context),/UNVERIFIED/);
 const old={...backup([row({log:[{d:20261120,t:2}]})]),app:'11.5.2.26183'};
 assert.equal(backupHistory(old,range,context).records.at(-1).status,'unknown');
});
test('unbound history uses one read-only inspect, honors authorization and configured 06:00 boundary',async t=>{
 const repo=new Repository({path:':memory:'});repo.claimOwner('owner');t.after(()=>repo.close());let reads=0;
 const management={config:{shortcuts:{inspect:{protocol:'streaks-backup-v2'}},native_completion:{timezone:'Asia/Shanghai',day_start:'06:00'}},capabilities:()=>({inspect:true}),run:async action=>{assert.equal(action,'inspect');reads++;return backup();}};
 const service=new HabitService({repository:repo,management,now:()=>new Date('2026-11-19T21:00:00Z')});
 const caller={owner_key:'owner',input_kind:'machine',source_event_id:'background'};
 const result=await taskActions(service,caller,{action:'history'},()=>assert.fail('no status, labels or write shortcut allowed'));
 assert.equal(result.range.end,'2026-11-19');assert.equal(reads,1);assert.equal(repo.listHabits('owner').length,0);
 await assert.rejects(taskActions(service,{...caller,owner_key:'intruder'},{action:'history'}));assert.equal(reads,1);
 await assert.rejects(taskActions(service,caller,{action:'history',end:'2026-11-20'}));assert.equal(reads,1);
 await assert.rejects(taskActions(service,caller,{action:'status',start:'2026-11-01'}),/HISTORY_ARGUMENTS/);
 assert.equal(service.context({...caller,session_id:'chat'}).task_actions.history,true);
});
