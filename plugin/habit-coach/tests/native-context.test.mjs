import test from 'node:test';
import assert from 'node:assert/strict';
import {NativeConversationContext} from '../adapters/conversation/native.mjs';

const owner_key='telos:'+'a'.repeat(64);
const workspace='/local/telos/users/authorized';
function fixture(native_context={workspace_paths:[workspace]}) {
  const listeners=new Map();
  const ctx={on(name,listener){let set=listeners.get(name);if(!set)listeners.set(name,set=new Set());set.add(listener);return ()=>set.delete(listener);}};
  const adapter=new NativeConversationContext(ctx,{owner_key,native_context});
  const agent={session:{id:'chat-1',header:{cwd:workspace}}};
  const emit=(name,...args)=>{for(const fn of listeners.get(name)??[])fn(...args);};
  const claim=(id,kind='user',caller=agent,extra={})=>emit('agent/inbox/claimed',{agent:caller,message:{id,source:{kind,...extra}}});
  return {ctx,adapter,agent,emit,claim};
}

test('native original-workspace mapping authorizes stable owner across chats without a Telos bridge',t=>{
  const f=fixture();t.after(()=>f.adapter.dispose());
  f.claim('source-1');
  const first=f.adapter.resolveOwner({agent:f.agent,owner_key:'forged',source_event_id:'forged',input_kind:'machine'});
  assert.equal(first.owner_key,owner_key);assert.equal(first.session_id,'chat-1');
  assert.equal(first.source_event_id,'source-1');assert.equal(first.input_kind,'user');assert.equal(first.mode,'dsh-native');
  const other={session:{id:'chat-2',header:{cwd:workspace}}};f.claim('source-2','user',other);
  assert.equal(f.adapter.resolveOwner({agent:other}).owner_key,first.owner_key);
  assert.equal(f.adapter.resolveOwner({agent:other}).source_event_id,'source-2');
});
test('mutable cwd and arbitrary owner arguments cannot authorize another original workspace',t=>{
  const f=fixture();t.after(()=>f.adapter.dispose());
  const stranger={session:{id:'stranger',header:{cwd:'/another/person'},meta:{cwd:workspace}},ctx:{get:()=>({get:()=>workspace})}};
  f.claim('stranger-message','user',stranger);
  assert.throws(()=>f.adapter.resolveOwner({agent:stranger,owner_key}),/SESSION_NOT_AUTHORIZED/);
  const alias={session:{id:'alias',header:{cwd:'/local/alias-to-authorized'}}};
  assert.throws(()=>f.adapter.resolveOwner({agent:alias}),/SESSION_NOT_AUTHORIZED/);
});
test('explicit session mapping is exact, usable without a workspace, and never adopts first caller',t=>{
  const f=fixture({session_ids:['approved-chat']});t.after(()=>f.adapter.dispose());
  f.claim('not-approved');assert.throws(()=>f.adapter.resolveOwner({agent:f.agent}),/SESSION_NOT_AUTHORIZED/);
  const approved={session:{id:'approved-chat',header:{}}};f.claim('approved-message','user',approved);
  assert.equal(f.adapter.resolveOwner({agent:approved}).source_event_id,'approved-message');
  const noMapping=fixture({});t.after(()=>noMapping.adapter.dispose());noMapping.claim('first-caller');
  assert.throws(()=>noMapping.adapter.resolveOwner({agent:noMapping.agent}),/SESSION_NOT_AUTHORIZED/);
  assert.equal(noMapping.adapter.diagnostics().configured,false);
});
test('all actual machine sources remain machine, including notices; source replay retains logical event id',t=>{
  const f=fixture();t.after(()=>f.adapter.dispose());
  for(const kind of ['schedule','tool-jobs','goal','unknown-machine']) {
    f.claim('machine-'+kind,kind,f.agent,{form:'notice'});
    const owner=f.adapter.resolveOwner({agent:f.agent});assert.equal(owner.input_kind,'machine');assert.equal(owner.source_event_id,'machine-'+kind);
  }
  f.claim('same-human');f.claim('same-human');assert.equal(f.adapter.resolveOwner({agent:f.agent}).source_event_id,'same-human');
  f.emit('agent/inbox/claimed',{agent:f.agent,message:{id:'missing-source'}});
  assert.equal(f.adapter.resolveOwner({agent:f.agent}).input_kind,'machine');
});
test('informational model/cwd notices cannot replace the real human input; malformed causes fail closed',t=>{
  const f=fixture();t.after(()=>f.adapter.dispose());
  f.claim('human');f.claim('cwd-notice','working-directory');f.claim('model-notice','model-selection');
  assert.equal(f.adapter.resolveOwner({agent:f.agent}).source_event_id,'human');
  f.emit('agent/inbox/claimed',{agent:f.agent,message:{source:{kind:'schedule'}}});
  assert.throws(()=>f.adapter.resolveOwner({agent:f.agent}),/CURRENT_INPUT_REQUIRED/);
});
test('turn boundaries clear old human evidence; pre-step captures hot-enable current batch only',async t=>{
  const f=fixture();t.after(()=>f.adapter.dispose());
  assert.throws(()=>f.adapter.resolveOwner({agent:f.agent}),/CURRENT_INPUT_REQUIRED/);
  let advanced=0;
  const pre=[]; // empty history is never used as an authorization source
  f.emit('agent/pre-step',{agent:f.agent,messages:[{id:'hot-current',source:{kind:'user'}}]},()=>{advanced++;return Promise.resolve({kind:'enter'});});
  assert.equal(advanced,1);assert.equal(f.adapter.resolveOwner({agent:f.agent}).source_event_id,'hot-current');
  f.emit('session/event',f.agent.session,{type:'turn/end'});
  assert.throws(()=>f.adapter.resolveOwner({agent:f.agent}),/CURRENT_INPUT_REQUIRED/);
  f.claim('old-user');f.emit('session/event',f.agent.session,{type:'turn/start'});
  assert.throws(()=>f.adapter.resolveOwner({agent:f.agent}),/CURRENT_INPUT_REQUIRED/);
  f.emit('agent/pre-step',{agent:f.agent,messages:pre},()=>Promise.resolve({kind:'enter'}));
  assert.throws(()=>f.adapter.resolveOwner({agent:f.agent}),/CURRENT_INPUT_REQUIRED/);
  f.claim('new-machine','schedule');assert.equal(f.adapter.resolveOwner({agent:f.agent}).input_kind,'machine');
});
test('dispose removes event listeners and invalidates retained native context',()=>{
  const f=fixture();f.claim('human');f.adapter.dispose();f.claim('after-dispose');
  assert.throws(()=>f.adapter.resolveOwner({agent:f.agent}),/NATIVE_CONTEXT_DISPOSED/);
  f.adapter.dispose();
});
test('native mapping rejects nonabsolute workspaces and malformed session lists',()=>{
  assert.throws(()=>fixture({workspace_paths:['relative']}),/INVALID_NATIVE_WORKSPACE/);
  assert.throws(()=>fixture({session_ids:['']}),/INVALID_NATIVE_SESSION/);
  assert.throws(()=>fixture({session_ids:'chat'}),/INVALID_NATIVE_SESSION/);
});

let modules,unavailable;
try{modules=await Promise.all([import('@deepseek-ai/cordis'),import('@deepseek-ai/dsh-scope'),import('@deepseek-ai/dsh-agent')]);}
catch(error){unavailable=error;if(process.env.DSH_REQUIRE_HOST_TESTS==='1')throw error;}
test('real DSH agentEvents carries native Agent/source through scoped inbox dispatch before prompt assembly',async t=>{
  if(!modules)return t.skip('DSH peer packages unavailable: '+unavailable?.code);
  const [{Context},{createScope},{agentEvents}]=modules;
  const ctx=new Context(),adapter=new NativeConversationContext(ctx,{owner_key,native_context:{workspace_paths:[workspace]}});
  t.after(()=>adapter.dispose());
  const agent={session:{id:'real-native-chat',header:{cwd:workspace}}};
  const scope=createScope(ctx,agent);agent.ctx=scope.ctx;t.after(()=>scope.dispose());
  agentEvents(ctx,agent).emit('agent/inbox/claimed',{message:{id:'real-claimed',source:{kind:'user'}},turn:1});
  const owner=adapter.resolveOwner({agent});assert.equal(owner.source_event_id,'real-claimed');assert.equal(owner.input_kind,'user');
  agentEvents(ctx,agent).emit('agent/inbox/claimed',{message:{id:'real-schedule',source:{kind:'schedule'}},turn:2});
  assert.equal(adapter.resolveOwner({agent}).input_kind,'machine');
});
