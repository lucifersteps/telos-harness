import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createFeatures} from '../plugin/proactive-features.mjs';
import {mountHabits} from '../plugin/habits.mjs';

async function fixture(t){
  const calls=[];
  const server=createServer(async(req,res)=>{
    let text='';for await(const b of req)text+=b;
    const data=JSON.parse(text);calls.push({path:req.url,data});
    const event={id:'intent',session:data.session,feature_id:'habit_coach',feature_payload:JSON.stringify(data.request),state:'planned'};
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify(req.url.endsWith('feature-schedule')?{event}:{}));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  let reconciled=0;const registry=createFeatures({url:`http://127.0.0.1:${server.address().port}`,token:'synthetic'},async()=>{reconciled++;});
  const agent={session:{id:'chat'}};registry.bindAgent(agent,'/fixture/users/'+'a'.repeat(64));
  const handler={checkFollowup:async()=>true,checkDelivery:async()=>true};
  const dispose=registry.registerFeature('dsh-habit-coach',handler);
  return {registry,agent,calls,handler,dispose,reconciled:()=>reconciled};
}
const request={feature_id:'dsh-habit-coach',event_id:'event',habit_id:'reading',plan_version:1,due_at:'2030-01-01T00:00:00Z',reason:'约定回访'};

test('module port binds recipient and owner to trusted input, machine input cannot promise a followup',async t=>{
  const f=await fixture(t);
  f.registry.observeInputs(f.agent,[{id:'human',source:{kind:'user'}}]);
  const result=await f.registry.scheduleFollowup({...request,owner_key:'forged',session_id:'other-chat'},{agent:f.agent});
  assert.equal(result.task_id,'intent');assert.equal(f.reconciled(),1);
  assert.equal(f.calls[0].data.session,'chat');assert.equal(f.calls[0].data.request.owner_key,'telos:'+'a'.repeat(64));
  assert.equal(f.calls[0].data.request.feature_id,'habit_coach');
  f.registry.clearTurn(f.agent);
  f.registry.observeInputs(f.agent,[{id:'timer',source:{kind:'schedule'}}]);
  await assert.rejects(f.registry.scheduleFollowup(request,{agent:f.agent}),/HUMAN_AGREEMENT_REQUIRED/);
  assert.equal(f.calls.length,1);
  f.registry.clearTurn(f.agent);assert.throws(()=>f.registry.resolveOwner({agent:f.agent}),/Trusted/);
});

test('unloaded modules cannot admit or deliver previously queued events',async t=>{
  const f=await fixture(t),e={id:'intent',feature_id:'habit_coach',session:'chat',input_id:'timer',feature_payload:JSON.stringify({...request,feature_id:'habit_coach',owner_key:'telos:'+'a'.repeat(64)})};
  assert.equal(await f.registry.check(e,'timer',true),true);f.dispose();
  assert.equal(await f.registry.check(e,'timer',true),false);
});

test('unload while an asynchronous delivery check is running invalidates its answer',async t=>{
  const f=await fixture(t),started=Promise.withResolvers(),release=Promise.withResolvers();
  f.handler.checkDelivery=async()=>{started.resolve();await release.promise;return true;};
  const e={id:'intent',feature_id:'habit_coach',session:'chat',feature_payload:JSON.stringify(request)};
  const pending=f.registry.check(e,'timer',true);await started.promise;f.dispose();release.resolve();
  assert.equal(await pending,false);
});

test('embedded loading reports a standalone plugin conflict without opening the dataset',async()=>{
  const ctx={tools:{get:()=>({})},plugin(){assert.fail('must not open another dataset instance');}};
  assert.equal((await mountHabits(ctx,{enabled:true},{})).phase,'conflict');
  assert.equal((await mountHabits(ctx,{enabled:false},{})).phase,'disabled');
});


test('human identity wins a mixed turn, but cannot leak into the next machine turn',async t=>{
  const f=await fixture(t);
  f.registry.observeInputs(f.agent,[{id:'human',source:{kind:'user'}},{id:'timer',source:{kind:'schedule'}}]);
  assert.equal(f.registry.resolveOwner({agent:f.agent}).source_event_id,'human');
  f.registry.clearTurn(f.agent);
  f.registry.observeInputs(f.agent,[{id:'later-timer',source:{kind:'schedule'}}]);
  assert.equal(f.registry.resolveOwner({agent:f.agent}).input_kind,'machine');
});
