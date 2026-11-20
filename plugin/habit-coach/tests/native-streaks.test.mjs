import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {inspectBackup,nativeCreateRequest,scheduleCode,NATIVE_EXPORT_VERSION} from '../adapters/streaks/backup.mjs';
import {StreaksManagementAdapter,validateManagementConfig} from '../adapters/streaks/management.mjs';
import {sameSchedule} from '../core/schedule.mjs';
import {inventory,resolveLabel} from '../adapters/streaks/actions.mjs';
const id='11111111-1111-4111-8111-111111111111',key='22222222-2222-4222-8222-222222222222';
const config={version:1,export_app_version:NATIVE_EXPORT_VERSION,schedules:['daily','weekdays'],shortcuts:{inspect:{name:'Inspect',protocol:'streaks-backup-v2',verified:true,unattended:true},create:{name:'Create',protocol:'streaks-create-weekdays-v1',verified:true,unattended:true}}};
const row=(patch={})=>({id,t:'test',st:'N',n:false,typ:0,fm:0,fdgd:0,ftpd:1,fdow:42,nt:[{st:'P',c:{b:'dsh-habit-coach:'+key}}],...patch});
const backup=(tasks=[row()])=>({app:NATIVE_EXPORT_VERSION,version:2,tasks});
test('formatted native title supplies missing names without overriding custom titles or admitting Health writes',()=>{
 const health=row({t:undefined,tf:'00:15前上床',tyn:'hk_bedtime',tyt:900});
 const task=inventory(backup([health]))[0];
 assert.equal(task.name,'00:15前上床');assert.equal(task.unavailable_reason,undefined);
 assert.equal(resolveLabel(task,[task],['♥︎ 00:15前上床']),'♥︎ 00:15前上床');
 assert.equal(inventory(backup([row({t:'起床',tf:'起床, 08:00'})]))[0].name,'起床');
 assert.equal(inventory(backup([row({t:' ',tf:'00:15前上床'})]))[0].name,'00:15前上床');
 assert.equal(inventory(backup([row({t:undefined,tf:' '})]))[0].unavailable_reason,'STREAKS_TASK_NAME_UNAVAILABLE');
 assert.throws(()=>inspectBackup(backup([health]),{name:task.name}),/CONFIGURATION_NOT_SUPPORTED/);
 assert.throws(()=>resolveLabel(task,[task,{task_id:key,name:task.name}],['♥︎ 00:15前上床']),/AMBIGUOUS/);
 for(const patch of [{tf:{}},{t:17,tf:'valid'}]){
  assert.throws(()=>inventory(backup([row(patch)])),/INVENTORY/);
  assert.throws(()=>inspectBackup(backup([row(patch)])),/IDENTITY/);
 }
});
test('old configuration accepts verified 11.5.3 exports without relaxing schema or identity checks',async()=>{
 const updated={...backup(),app:'11.5.3.26189'};
 for(const configured of [NATIVE_EXPORT_VERSION,'11.5.3.26189']){
  const adapter=new StreaksManagementAdapter({config:{...config,export_app_version:configured},runner:async(_,args)=>writeFile(args[args.indexOf('-o')+1],JSON.stringify(updated))});
  assert.equal((await adapter.inspect({name:'test'}))[0].task_id,id);
  assert.equal(inventory(updated)[0].task_id,id);
 }
 for(const patch of [{app:'11.5.4.99999'},{version:3},{tasks:{}},{tasks:Array(501).fill(row())}]){
  assert.throws(()=>inventory({...updated,...patch}),/UNVERIFIED_STREAKS_EXPORT/);
  assert.throws(()=>inspectBackup({...updated,...patch}),/VERSION_NOT_VERIFIED/);
 }
 for(const tasks of [[row(),row()],[row({id:'invalid'})]]){
  assert.throws(()=>inventory({...updated,tasks}),/INVENTORY/);
  assert.throws(()=>inspectBackup({...updated,tasks}),/IDENTITY/);
 }
 assert.throws(()=>validateManagementConfig({...config,export_app_version:'unknown'}),/INVALID_NATIVE/);
 assert.throws(()=>inspectBackup(updated,{},'unknown'),/VERSION_NOT_VERIFIED/);
 assert.throws(()=>inspectBackup({...updated,tasks:[row({n:true})]}),/NOT_SUPPORTED/);
});
test('unified bridge routes creation and independent inspection through one shortcut',async()=>{
 const unified={...config,unified_shortcut:'Telos-Streaks',shortcuts:Object.fromEntries(Object.entries(config.shortcuts).map(([k,v])=>[k,{...v,name:'Telos-Streaks'}]))};
 const calls=[];
 const adapter=new StreaksManagementAdapter({config:unified,runner:async(_,args)=>{
  assert.equal(args[1],'Telos-Streaks');
  const input=args[args.indexOf('-i')+1];assert.ok(input.endsWith('.txt'));
  const raw=await readFile(input,'utf8'),request=JSON.parse(raw);calls.push(request.action);
  if(request.action==='create')assert.ok(raw.startsWith('{"schedule_code":42,'));
  else assert.equal(request.action,'inspect');
  await writeFile(args[args.indexOf('-o')+1],request.action==='create'?'created':JSON.stringify(backup()));
 }});
 assert.deepEqual(await adapter.write('create',{name:'test',request_id:key,schedule:{kind:'weekdays',days:[1,3,5]}}),{task_id:id});
 assert.deepEqual(calls,['create','inspect']);
 assert.throws(()=>validateManagementConfig({...unified,shortcuts:config.shortcuts}),/INVALID_UNIFIED/);
});
test('all 127 weekday combinations roundtrip without mixing Sunday and Monday',()=>{
 for(let mask=1;mask<128;mask++) {
  const observation=inspectBackup(backup([row({fdow:mask})]))[0];
  assert.equal(scheduleCode(observation.schedule),mask);
 }
 assert.equal(scheduleCode({kind:'weekdays',days:[1,3,5]}),42);
 assert.equal(scheduleCode({kind:'weekdays',days:[7]}),1);
 assert.equal(sameSchedule({kind:'weekdays',days:[1,2,3,4,5,6,7]},{kind:'daily'}),true);
 assert.throws(()=>scheduleCode({kind:'weekly_days',count:3}),/NOT_VERIFIED/);
});
test('native request prefix cannot be injected through task text and carries durable marker',()=>{
 const payload=nativeCreateRequest({name:'x {"schedule_code":1,\n $(bad)',request_id:key,schedule:{kind:'weekdays',days:[2,4,6]}});
 assert.equal(JSON.stringify(payload).startsWith('{"schedule_code":84,'),true);
 assert.equal(payload.creation_key,'dsh-habit-coach:'+key);
 assert.throws(()=>nativeCreateRequest({...payload,request_id:'not-an-operation-id',schedule:{kind:'daily'}}),/INVALID/);
});
test('backup filters unrelated private tasks but refuses unsupported matching tasks and unknown versions',()=>{
 const good=inspectBackup(backup([row(),row({id:key,t:'unrelated timed',tyt:1800})]),{name:'test'});
 assert.equal(good.length,1);assert.equal(good[0].creation_key,key);assert.equal(good[0].log,undefined);
 for(const patch of [{n:true},{typ:1},{fm:1},{fdgd:1},{ftpd:2},{st:'A'},{fdow:0},{tyn:'health'}])assert.throws(()=>inspectBackup(backup([row(patch)])),/NOT_SUPPORTED/);
 assert.throws(()=>inspectBackup({...backup(),app:'new-version'}),/VERSION_NOT_VERIFIED/);
 assert.throws(()=>inspectBackup(backup([row(),row()])),/IDENTITY/);
});
test('native creation receipt requires real ID and marker from an independent export; update cannot be enabled',async()=>{
 let reads=0,creates=0;
 const adapter=new StreaksManagementAdapter({config,runner:async(_,args)=>{
  const output=args[args.indexOf('-o')+1];
  if(args[1]==='Create') {
   creates++;const request=JSON.parse(await readFile(args[args.indexOf('-i')+1]));assert.equal(request.schedule_code,42);assert.equal(request.creation_key,'dsh-habit-coach:'+key);
   await writeFile(output,'test');
  } else {reads++;await writeFile(output,JSON.stringify(backup()));}
 }});
 assert.deepEqual(await adapter.write('create',{name:'test',request_id:key,schedule:{kind:'weekdays',days:[1,3,5]}}),{task_id:id});
 assert.equal(reads,1);assert.equal(creates,1);assert.equal(adapter.capabilities().update,false);
 assert.throws(()=>validateManagementConfig({...config,shortcuts:{...config.shortcuts,update:{name:'Unsafe-update',protocol:'task-management-v1',verified:true,unattended:true}}}),/INVALID_NATIVE/);
});
test('successful native command without matching creation marker stays unconfirmed',async()=>{
 const adapter=new StreaksManagementAdapter({config,runner:async(_,args)=>writeFile(args[args.indexOf('-o')+1],args[1]==='Create'?'test':JSON.stringify(backup([row({nt:[]})])))});
 await assert.rejects(adapter.write('create',{name:'test',request_id:key,schedule:{kind:'daily'}}),/UNCONFIRMED/);
});

test('native export uses no input and no .json output suffix (macOS silently drops that output)',async()=>{
 const adapter=new StreaksManagementAdapter({config,runner:async(_,args)=>{
  assert.equal(args.includes('-i'),false);
  const output=args[args.indexOf('-o')+1];assert.equal(output.endsWith('.json'),false);
  await writeFile(output,JSON.stringify(backup()));
 }});
 assert.equal((await adapter.inspect({name:'test'}))[0].task_id,id);
});

test('native bridge cannot enable a delete action absent from the verified app protocol',()=>{
 assert.equal(new StreaksManagementAdapter({config}).capabilities().delete,false);
 assert.throws(()=>validateManagementConfig({...config,shortcuts:{...config.shortcuts,delete:{name:'Delete',protocol:'task-management-v1',verified:true,unattended:true}}}),/INVALID_NATIVE/);
});
test('deletion presence evidence requires a complete inventory, not an empty filtered search',async()=>{
 const bridge={version:1,schedules:['daily'],shortcuts:{inspect:{name:'Inspect',protocol:'task-management-v1',verified:true,unattended:true},delete:{name:'Delete',protocol:'task-management-v1',verified:true,unattended:true}}};
 let response={version:1,tasks:[]};
 const adapter=new StreaksManagementAdapter({config:bridge,runner:async(_,args)=>writeFile(args[args.indexOf('-o')+1],JSON.stringify(response))});
 await assert.rejects(adapter.exists(id),/INVENTORY_UNCONFIRMED/);
 response={version:1,inventory_complete:true,task_ids:[id]};assert.equal(await adapter.exists(id),true);
 response={version:1,inventory_complete:true,task_ids:[]};assert.equal(await adapter.exists(id),false);
 response={version:1,inventory_complete:true,task_ids:[id,id]};await assert.rejects(adapter.exists(id),/INVENTORY_UNCONFIRMED/);
 response={version:1,task_id:id};await assert.rejects(adapter.write('delete',{task_id:id}),/RECEIPT_UNCONFIRMED/);
 response={version:1,task_id:id,deleted:true};assert.deepEqual(await adapter.write('delete',{task_id:id}),{task_id:id,deleted:true});
});
