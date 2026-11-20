import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Followups,FEATURE,followupCapabilities} from '../plugin/followups.mjs';
import {Repository} from '../storage/repository.mjs';

function deferred() {let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};}
function fixture({path=':memory:',lifecycleRead=false}={}) {
  let time=Date.parse('2030-01-01T00:00:00Z'); const now=()=>new Date(time);
  const owner={owner_key:'trusted-user',session_id:'chat-original',source_event_id:'human-agreement',input_kind:'user',timezone:'Asia/Shanghai'};
  const repo=new Repository({path,now});repo.claimOwner(owner.owner_key);
  const habit=repo.current(owner.owner_key)??repo.createHabit(owner.owner_key,{habit_id:'habit-one',name:'one page'});
  if(!habit.current_plan_version)repo.savePlan(owner.owner_key,habit.habit_id,{plan:{minimum_action:'one page'},accepted:true,source_event_id:'accepted-plan'});
  if(lifecycleRead)repo.setBinding(owner.owner_key,habit.habit_id,{version:1});
  const adapter={capabilities:()=>({lifecycle_read:lifecycleRead}),read:async()=>({status:'incomplete'})};
  const rows=[],cancelled=[],handlers=new Map();let creates=0,throwReceipt=false,delayCreate;
  const bridge={
    version:1,
    registerFeature(id,handler){assert.equal(handlers.has(id),false);handlers.set(id,handler);return ()=>handlers.delete(id);},
    async scheduleFollowup(request) {
      let row=rows.find(r=>r.request.event_id===request.event_id&&r.request.feature_id===request.feature_id);
      if(!row) {row={id:`native-${++creates}`,status:'active',request:{...request,owner_key:owner.owner_key,session_id:owner.session_id}};rows.push(row);}
      if(delayCreate)await delayCreate.promise;
      if(throwReceipt){throwReceipt=false;throw new Error('native create committed, receipt lost');}
      return {task_id:row.id,status:row.status};
    },
    async listFeatureFollowups(id){return rows.filter(r=>r.request.feature_id===id);},
    async cancelFeatureFollowup(id,taskId){const row=rows.find(r=>r.id===taskId);assert.equal(row?.request.feature_id,id);row.status='inactive';cancelled.push(taskId);return {deleted:true};}
  };
  const config={owner_key:owner.owner_key,maxFollowupAgeMinutes:120};
  const followups=new Followups({repository:repo,adapter,config,now});
  const args={reason:'用户约定的一次回顾',due_at:'2030-01-01T00:01:00Z'};
  const schedule=()=>followups.schedule(owner,args,{},bridge);
  const atDue=()=>{time=Date.parse(args.due_at);};
  const admission=(row=rows[0],patch={})=>({request:{...row.request},owner:{...owner,input_kind:'machine',source_event_id:'native-input'},task_id:row.id,...patch});
  return {repo,owner,habit,adapter,bridge,followups,args,rows,cancelled,handlers,config,now,schedule,atDue,admission,
    advance:ms=>{time+=ms;},throwReceipt:()=>{throwReceipt=true;},delayCreate:()=>{delayCreate=deferred();return delayCreate;},creates:()=>creates};
}

test('missing optional followup bridge reports a capability limit without saving any intent',async t=>{
  const f=fixture();t.after(()=>f.repo.close());
  for(const bridge of [undefined,{}, {...f.bridge,version:999}, {...f.bridge,listFeatureFollowups:undefined}]) {
    assert.equal(followupCapabilities(bridge).available,false);
    assert.equal(f.followups.attach(bridge),false);
    const result=await f.followups.schedule(f.owner,f.args,{},bridge);
    assert.equal(result.ok,false);assert.equal(result.supported,false);
    assert.equal(result.code,'AUTOMATIC_FOLLOWUP_UNAVAILABLE');
    assert.deepEqual(f.repo.listAllFollowups(),[]);
    assert.equal(f.creates(),0);assert.equal(f.handlers.size,0);
  }
});

test('Telos coordinator v2 supports the guarded followup protocol',async t=>{
  const f=fixture();t.after(()=>f.repo.close());
  const bridge={...f.bridge,version:2};
  assert.equal(followupCapabilities(bridge).available,true);
  assert.equal(followupCapabilities(bridge).provider,'telos-proactive-v2');
  assert.equal(f.followups.attach(bridge),true);
  await f.followups.chain;
  assert.equal((await f.followups.schedule(f.owner,f.args,{},bridge)).ok,true);
});

test('unavailable optional scheduler cannot leave another bridge registered during plugin disposal',async t=>{
  const f=fixture();t.after(()=>f.repo.close());
  const registrations=new Set();
  const bridge=label=>({...f.bridge,registerFeature(){registrations.add(label);return ()=>registrations.delete(label);},
    async listFeatureFollowups(){throw new Error('optional scheduler unavailable');}});
  f.followups.attach(bridge('one'));f.followups.attach(bridge('two'));
  assert.equal(registrations.size,2);
  const result=await f.followups.dispose();
  assert.equal(registrations.size,0);assert.equal(result.cleanup_errors.length,2);
  assert.equal(f.followups.enabled,false);
});

test('followup agreement is human-only, future and bound to active accepted plan',async t=>{
  const f=fixture();t.after(()=>f.repo.close());
  await assert.rejects(f.followups.schedule({...f.owner,input_kind:'machine'},f.args,{},f.bridge),/HUMAN_AGREEMENT/);
  await assert.rejects(f.followups.schedule(f.owner,{...f.args,due_at:'2030-01-01T00:00:00Z'},{},f.bridge),/FUTURE/);
  await assert.rejects(f.followups.schedule(f.owner,{...f.args,due_at:'2030-01-01T12:00:00'},{},f.bridge),/ABSOLUTE/);
  f.repo.setLifecycle(f.owner.owner_key,f.habit.habit_id,'paused');
  await assert.rejects(f.schedule(),/ACTIVE_PLAN/);assert.equal(f.creates(),0);
});
test('uncertain native create is saved as unknown, replay resolves original event without a second task',async t=>{
  const f=fixture();t.after(()=>f.repo.close());f.throwReceipt();
  const a=await f.schedule();assert.equal(a.ok,false);assert.equal(a.intent.status,'unknown');assert.equal(f.creates(),1);
  const b=await f.schedule();assert.equal(b.ok,true);assert.equal(b.intent.status,'scheduled');assert.equal(f.creates(),1);
  assert.equal(a.intent.intent_id,b.intent.intent_id);assert.equal(b.intent.host_task_id,'native-1');
  assert.equal((await f.schedule()).replayed,true);assert.equal(f.creates(),1);
});
test('startup reconciles the persisted unknown receipt; does not recreate a missing host task',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'habit-followups-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const f=fixture({path:join(dir,'state.sqlite')});f.throwReceipt();const first=await f.schedule();f.repo.close();
  const repo=new Repository({path:join(dir,'state.sqlite'),now:f.now});t.after(()=>repo.close());
  const restarted=new Followups({repository:repo,adapter:f.adapter,config:f.config,now:f.now});
  restarted.attach(f.bridge);await restarted.chain;
  assert.equal(repo.getFollowup(f.owner.owner_key,first.intent.intent_id).status,'scheduled');assert.equal(f.creates(),1);
  f.rows.length=0;await restarted.reconcile(f.bridge);
  assert.equal(repo.getFollowup(f.owner.owner_key,first.intent.intent_id).status,'unknown');assert.equal(f.creates(),1);
});
test('startup cancels invalidated feature tasks while leaving other features intact',async t=>{
  const f=fixture();t.after(()=>f.repo.close());const result=await f.schedule();
  f.rows.push({id:'unrelated',status:'active',request:{feature_id:'other-feature',event_id:'other',owner_key:f.owner.owner_key}});
  f.repo.invalidateFollowups(f.owner.owner_key,f.habit.habit_id,'plan_changed');
  f.followups.attach(f.bridge);await f.followups.chain;
  assert.deepEqual(f.cancelled,[result.intent.host_task_id]);assert.equal(f.rows.find(r=>r.id==='unrelated').status,'active');
});
test('arrival before due, wrong owner/session/task/plan/reason and expired catch-up are suppressed',async t=>{
  const f=fixture();t.after(()=>f.repo.close());const result=await f.schedule();
  assert.equal(await f.followups.check(f.admission()),false);f.atDue();
  const input=f.admission();
  for(const changed of [
    {...input,owner:{...input.owner,owner_key:'someone-else'}},
    {...input,owner:{...input.owner,session_id:'other-chat'}},
    {...input,task_id:'other-native-task'},
    {...input,request:{...input.request,plan_version:2}},
    {...input,request:{...input.request,reason:'unagreed reason'}},
    {...input,request:{...input.request,feature_id:'other-feature'}},
  ])assert.equal(await f.followups.check(changed),false);
  f.advance(121*60000);assert.equal(await f.followups.check(input),false);
  assert.equal(f.repo.getFollowup(f.owner.owner_key,result.intent.intent_id).status,'expired');
});
test('same queued event can be checked again before model; plan or pause changes suppress it',async t=>{
  for(const change of ['plan','pause']) {
    const f=fixture();t.after(()=>f.repo.close());const result=await f.schedule();f.atDue();
    assert.equal(await f.followups.check(f.admission()),true);assert.equal(await f.followups.check(f.admission()),true);
    if(change==='plan')f.repo.savePlan(f.owner.owner_key,f.habit.habit_id,{plan:{minimum_action:'new version'},accepted:true,source_event_id:'new-accepted-plan'});
    else f.repo.setLifecycle(f.owner.owner_key,f.habit.habit_id,'paused');
    assert.equal(await f.followups.check(f.admission()),false);
    f.followups.finished(f.owner.session_id,['native-input']);
    assert.equal(f.repo.getFollowup(f.owner.owner_key,result.intent.intent_id).status,'invalidated');
  }
});
test('finish marks admitted intent processed, and subsequent delivery stays suppressed',async t=>{
  const f=fixture();t.after(()=>f.repo.close());const result=await f.schedule();f.atDue();
  assert.equal(await f.followups.check(f.admission()),true);f.followups.finished('another-chat',['native-input']);
  assert.equal(f.repo.getFollowup(f.owner.owner_key,result.intent.intent_id).status,'dispatched');
  f.followups.finished(f.owner.session_id,['native-input']);
  assert.equal(f.repo.getFollowup(f.owner.owner_key,result.intent.intent_id).status,'processed');
  assert.equal(await f.followups.check(f.admission()),false);
});
test('disable invalidates queued intents and unregisters only this feature, keeping unrelated tasks',async t=>{
  const f=fixture();t.after(()=>f.repo.close());f.followups.attach(f.bridge);await f.followups.chain;
  const result=await f.schedule();f.atDue();assert.equal(await f.followups.check(f.admission()),true);
  f.handlers.set('other-feature',{});f.rows.push({id:'unrelated',status:'active',request:{feature_id:'other-feature',event_id:'other',owner_key:f.owner.owner_key}});
  await f.followups.dispose();assert.equal(await f.followups.check(f.admission()),false);
  assert.equal(f.repo.getFollowup(f.owner.owner_key,result.intent.intent_id).status,'invalidated');
  assert.equal(f.handlers.has(FEATURE),false);assert.equal(f.handlers.has('other-feature'),true);
  assert.equal(f.rows.find(r=>r.id==='unrelated').status,'active');
  await assert.rejects(f.schedule(),/FEATURE_DISABLED/);
});
test('observed Streaks pause/archive suppresses reminders and invalidates future followups',async t=>{
  for(const status of ['paused','archived']) {
    const f=fixture({lifecycleRead:true});t.after(()=>f.repo.close());await f.schedule();f.atDue();
    f.adapter.read=async()=>({status});assert.equal(await f.followups.check(f.admission()),false);
    assert.equal(f.repo.getHabit(f.owner.owner_key,f.habit.habit_id).lifecycle,status);
    assert.equal(f.repo.listFollowups(f.owner.owner_key,f.habit.habit_id)[0].status,'invalidated');
  }
});
test('unavailable required fresh lifecycle observation suppresses ordinary reminder',async t=>{
  const f=fixture({lifecycleRead:true});t.after(()=>f.repo.close());await f.schedule();f.atDue();
  f.adapter.read=async()=>{throw new Error('sync unavailable');};
  assert.equal(await f.followups.check(f.admission()),false);
  assert.equal(f.repo.getHabit(f.owner.owner_key,f.habit.habit_id).lifecycle,'active');
});
test('pause, plan change or disable during App read cannot resurrect an invalidated intent',async t=>{
  for(const change of ['pause','plan','disable']) {
    const f=fixture({lifecycleRead:true});t.after(()=>f.repo.close());const result=await f.schedule();f.atDue();
    const reading=deferred(),continueRead=deferred();f.adapter.read=async()=>{reading.resolve();await continueRead.promise;return {status:'incomplete'};};
    const check=f.followups.check(f.admission());await reading.promise;
    if(change==='pause')f.repo.setLifecycle(f.owner.owner_key,f.habit.habit_id,'paused');
    else if(change==='plan')f.repo.savePlan(f.owner.owner_key,f.habit.habit_id,{plan:{minimum_action:'new'},accepted:true,source_event_id:'new-plan'});
    else await f.followups.dispose();
    continueRead.resolve();assert.equal(await check,false);
    assert.equal(f.repo.getFollowup(f.owner.owner_key,result.intent.intent_id).status,'invalidated');
  }
});
test('host create finishing after pause, plan change or disable retains invalidation and cancels returned task',async t=>{
  for(const change of ['pause','plan','disable']) {
    const f=fixture();t.after(()=>f.repo.close());const wait=f.delayCreate(),pending=f.schedule();
    await new Promise(resolve=>setImmediate(resolve));assert.equal(f.creates(),1);
    if(change==='pause')f.repo.setLifecycle(f.owner.owner_key,f.habit.habit_id,'paused');
    else if(change==='plan')f.repo.savePlan(f.owner.owner_key,f.habit.habit_id,{plan:{minimum_action:'new'},accepted:true,source_event_id:'new-plan'});
    else await f.followups.dispose();
    wait.resolve();const result=await pending;
    assert.equal(result.ok,false);assert.equal(result.intent.status,'invalidated');assert.equal(result.intent.host_task_id,'native-1');assert.deepEqual(f.cancelled,['native-1']);
  }
});
test('unknown host receipt after concurrent invalidation cannot revive intent as unknown',async t=>{
  const f=fixture();t.after(()=>f.repo.close());const wait=f.delayCreate();f.throwReceipt();const pending=f.schedule();
  await new Promise(resolve=>setImmediate(resolve));f.repo.setLifecycle(f.owner.owner_key,f.habit.habit_id,'paused');wait.resolve();
  const result=await pending;assert.equal(result.intent.status,'invalidated');assert.equal(result.ok,false);
});

test('busy human turn finish does not process a reminder admitted for a later queued turn',async t=>{
  const f=fixture();t.after(()=>f.repo.close());const result=await f.schedule();f.atDue();
  assert.equal(await f.followups.check(f.admission()),true);
  f.followups.finished(f.owner.session_id,['human-turn-input']);
  assert.equal(f.repo.getFollowup(f.owner.owner_key,result.intent.intent_id).status,'dispatched');
  f.followups.finished(f.owner.session_id); // No consumed message evidence is not completion.
  assert.equal(f.repo.getFollowup(f.owner.owner_key,result.intent.intent_id).status,'dispatched');
  assert.equal(await f.followups.check(f.admission()),true);
  f.followups.finished(f.owner.session_id,['native-input']);
  assert.equal(f.repo.getFollowup(f.owner.owner_key,result.intent.intent_id).status,'processed');
});
test('same source passes gate and pre-step; a new machine event for same native task is refused',async t=>{
  const f=fixture();t.after(()=>f.repo.close());const result=await f.schedule();f.atDue();
  const input=f.admission();assert.equal(await f.followups.check(input),true);assert.equal(await f.followups.check(input),true);
  assert.equal(f.repo.getFollowup(f.owner.owner_key,result.intent.intent_id).admission_source_event_id,'native-input');
  assert.equal(await f.followups.check({...input,owner:{...input.owner,source_event_id:'duplicate-native-input'}}),false);
  assert.equal(await f.followups.check({...input,owner:{...input.owner,source_event_id:''}}),false);
  assert.equal(await f.followups.check({...input,owner:{...input.owner,input_kind:'user'}}),false);
});
test('dispatch source survives restart; same queued input can finish but new duplicate is refused',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'habit-followups-dispatch-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const f=fixture({path:join(dir,'state.sqlite')});const result=await f.schedule();f.atDue();assert.equal(await f.followups.check(f.admission()),true);
  f.rows[0].status='inactive';f.repo.close();
  const repo=new Repository({path:join(dir,'state.sqlite'),now:f.now});t.after(()=>repo.close());
  const restarted=new Followups({repository:repo,adapter:f.adapter,config:f.config,now:f.now});restarted.attach(f.bridge);await restarted.chain;
  assert.equal(repo.getFollowup(f.owner.owner_key,result.intent.intent_id).status,'dispatched');
  const input=f.admission();assert.equal(await restarted.check({...input,owner:{...input.owner,source_event_id:'duplicate-after-restart'}}),false);
  assert.equal(await restarted.check(input),true);restarted.finished(f.owner.session_id,['native-input']);
  assert.equal(repo.getFollowup(f.owner.owner_key,result.intent.intent_id).status,'processed');
  assert.equal(await restarted.check(input),false);
  const twice=new Followups({repository:repo,adapter:f.adapter,config:f.config,now:f.now});
  assert.equal(await twice.check(input),false);
});
test('reconcile cannot downgrade dispatched intent when native becomes inactive or disappears',async t=>{
  const f=fixture();t.after(()=>f.repo.close());const result=await f.schedule();f.atDue();assert.equal(await f.followups.check(f.admission()),true);
  f.rows[0].status='inactive';await f.followups.reconcile(f.bridge);
  assert.equal(f.repo.getFollowup(f.owner.owner_key,result.intent.intent_id).status,'dispatched');
  f.rows.length=0;await f.followups.reconcile(f.bridge);
  assert.equal(f.repo.getFollowup(f.owner.owner_key,result.intent.intent_id).status,'dispatched');
});
test('native create receipt arriving after dispatch cannot downgrade queued intent',async t=>{
  const f=fixture();t.after(()=>f.repo.close());const wait=f.delayCreate(),pending=f.schedule();
  await new Promise(resolve=>setImmediate(resolve));f.atDue();assert.equal(await f.followups.check(f.admission()),true);
  f.rows[0].status='inactive';wait.resolve();await pending;
  const intent=f.repo.listFollowups(f.owner.owner_key,f.habit.habit_id)[0];
  assert.equal(intent.status,'dispatched');assert.equal(intent.admission_source_event_id,'native-input');
});
test('two concurrent distinct source checks cannot both claim one reminder through an App read',async t=>{
  const f=fixture({lifecycleRead:true});t.after(()=>f.repo.close());await f.schedule();f.atDue();
  const reading=deferred(),resume=deferred();let reads=0;
  f.adapter.read=async()=>{if(++reads===2)reading.resolve();await resume.promise;return {status:'incomplete'};};
  const first=f.admission(),second={...first,owner:{...first.owner,source_event_id:'second-source'}};
  const a=f.followups.check(first),b=f.followups.check(second);await reading.promise;resume.resolve();
  const statuses=await Promise.all([a,b]);assert.equal(statuses.filter(Boolean).length,1);
});

test('startup reconciliation reads each latest intent after an earlier asynchronous cancellation',async t=>{
  const f=fixture();t.after(()=>f.repo.close());const first=await f.schedule();
  f.owner.source_event_id='second-human-agreement';const second=await f.schedule();
  f.repo.updateFollowup(f.owner.owner_key,first.intent.intent_id,{status:'invalidated'});f.atDue();
  const cancelling=deferred(),release=deferred(),cancel=f.bridge.cancelFeatureFollowup;
  f.bridge.cancelFeatureFollowup=async(...args)=>{cancelling.resolve();await release.promise;return cancel(...args);};
  const reconciling=f.followups.reconcile(f.bridge);await cancelling.promise;
  assert.equal(await f.followups.check(f.admission(f.rows[1])),true);f.rows[1].status='inactive';
  release.resolve();await reconciling;
  assert.equal(f.repo.getFollowup(f.owner.owner_key,second.intent.intent_id).status,'dispatched');
});


test('embedded runtime restart preserves agreed followups, explicit disable still invalidates',async t=>{
  const f=fixture();t.after(()=>f.repo.close());f.config.preserveFollowupsOnDispose=true;
  f.followups.attach(f.bridge);await f.followups.chain;const result=await f.schedule();
  await f.followups.dispose();
  assert.equal(f.repo.getFollowup(f.owner.owner_key,result.intent.intent_id).status,'scheduled');
  assert.equal(f.cancelled.length,0);assert.equal(f.handlers.has(FEATURE),false);
});

test('delivery eligibility survives turn completion but rejects a later pause or plan revision',async t=>{
  for(const change of ['pause','plan']){
    const f=fixture();t.after(()=>f.repo.close());await f.schedule();f.atDue();
    const input=f.admission();assert.equal(await f.followups.check(input),true);
    f.followups.finished(f.owner.session_id,['native-input']);
    assert.equal(await f.followups.checkDelivery(input),true);
    if(change==='pause')f.repo.setLifecycle(f.owner.owner_key,f.habit.habit_id,'paused');
    else f.repo.savePlan(f.owner.owner_key,f.habit.habit_id,{plan:{minimum_action:'new'},accepted:true,source_event_id:'new-plan'});
    assert.equal(await f.followups.checkDelivery(input),false);
  }
});

test('human deferral releases the admission identity without accepting a new agreement',async t=>{
  const f=fixture();t.after(()=>f.repo.close());await f.schedule();f.atDue();
  const input=f.admission();assert.equal(await f.followups.check(input),true);
  f.followups.defer(input);f.followups.finished(f.owner.session_id,['native-input']);
  const next={...input,owner:{...input.owner,source_event_id:'next-input'}};
  assert.equal(await f.followups.check(next),true);
});

test('delivery rechecks after asynchronous lifecycle read; a pause wins the race',async t=>{
  const f=fixture({lifecycleRead:true});t.after(()=>f.repo.close());await f.schedule();f.atDue();
  const input=f.admission();assert.equal(await f.followups.check(input),true);
  const reading=deferred(),release=deferred();
  f.adapter.read=async()=>{reading.resolve();await release.promise;return {status:'incomplete'};};
  const result=f.followups.checkDelivery(input);await reading.promise;
  f.repo.setLifecycle(f.owner.owner_key,f.habit.habit_id,'paused');release.resolve();
  assert.equal(await result,false);
});


test('v2 restart preserves completed model output awaiting delivery, then cancels after pause',async t=>{
  const f=fixture();t.after(()=>f.repo.close());f.bridge.version=2;f.config.preserveFollowupsOnDispose=true;
  f.followups.attach(f.bridge);await f.followups.chain;await f.schedule();f.atDue();
  const input=f.admission();assert.equal(await f.followups.check(input),true);
  f.followups.finished(f.owner.session_id,['native-input']);
  await f.followups.dispose();assert.deepEqual(f.cancelled,[]);
  const restarted=new Followups({repository:f.repo,adapter:f.adapter,config:f.config,now:f.now});
  restarted.attach(f.bridge);await restarted.chain;
  assert.deepEqual(f.cancelled,[]);assert.equal(await restarted.checkDelivery(input),true);
  assert.equal(await restarted.check(input),false); // Never rerun the model for a queued receipt.
  f.repo.setLifecycle(f.owner.owner_key,f.habit.habit_id,'paused');await restarted.reconcile(f.bridge);
  assert.deepEqual(f.cancelled,['native-1']);assert.equal(await restarted.checkDelivery(input),false);
});

test('unknown required lifecycle state defers execution and blocks delivery',async t=>{
  const f=fixture({lifecycleRead:true});t.after(()=>f.repo.close());await f.schedule();f.atDue();
  f.adapter.read=async()=>({status:'unknown'});
  assert.equal(await f.followups.check(f.admission()),false);
  assert.equal(f.followups.isPending(f.admission()),true);
  assert.equal(await f.followups.checkDelivery(f.admission()),false);
  f.adapter.read=async()=>({status:'incomplete'});
  assert.equal(await f.followups.check(f.admission()),true);
});
