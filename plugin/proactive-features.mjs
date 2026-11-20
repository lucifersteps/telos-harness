// Module registry and trusted conversation port. Timers/outboxes remain host-owned.
import {basename,resolve} from 'node:path';
import {post} from './bridge.mjs';
const alias=id=>id==='dsh-habit-coach'?'habit_coach':id;
const active=new Set(['planned','running','queued']);
export function createFeatures(service,reconcile=async()=>{}) {
  const handlers=new Map(),identities=new WeakMap(),turns=new WeakMap();
  const request=(path,data)=>post(service,'/proactive/'+path,data,AbortSignal.timeout(15000));
  const decode=e=>{const value=JSON.parse(e.feature_payload);return {...value,feature_id:value.feature_id==='habit_coach'?'dsh-habit-coach':value.feature_id};};
  const row=e=>({id:e.id,status:active.has(e.state)?'active':'inactive',sessionId:e.session,request:decode(e)});
  const ownerFor=(e,input=e.input_id)=>({owner_key:decode(e).owner_key,session_id:e.session,source_event_id:input,input_kind:'machine'});
  const registered=id=>{const h=handlers.get(alias(id));if(!h)throw Error('主动消息模块未就绪。');return h;};
  const bridge={
    version:2,
    bindAgent(agent,directory){
      const id=basename(resolve(directory));if(!/^[a-f0-9]{64}$/.test(id))throw Error('Invalid trusted owner');
      identities.set(agent,{owner_key:'telos:'+id,session_id:agent.session.id});
      return ()=>{identities.delete(agent);turns.delete(agent);};
    },
    observeInputs(agent,messages){
      for(const m of messages){
        if(m.source?.kind==='telos-proactive-queue-wake')continue;
        const kind=m.source?.kind==='user'?'user':'machine';
        // A coalesced timer must not replace the human identity of this turn.
        if(kind==='machine'&&turns.get(agent)?.input_kind==='user')continue;
        turns.set(agent,{source_event_id:m.id,input_kind:kind});
      }
    },
    clearTurn(agent){turns.delete(agent);},
    resolveOwner(exec){const id=identities.get(exec?.agent),input=turns.get(exec?.agent);if(!id||!input?.source_event_id)throw Error('Trusted current input required');return {...id,...input};},
    registerFeature(id,handler){
      const key=alias(id);if(key==='checkin'||handlers.has(key))throw Error('Feature already registered');
      if(typeof handler.checkFollowup!=='function'||typeof handler.checkDelivery!=='function')throw Error('Feature execution and delivery checks required');
      handlers.set(key,handler);
      return ()=>{if(handlers.get(key)===handler)handlers.delete(key);};
    },
    async scheduleFollowup(value,exec){
      registered(value.feature_id);
      const owner=bridge.resolveOwner(exec);if(owner.input_kind!=='user')throw Error('HUMAN_AGREEMENT_REQUIRED');
      const normalized={feature_id:alias(value.feature_id),event_id:value.event_id,habit_id:value.habit_id,plan_version:value.plan_version,
        due_at:value.due_at,reason:value.reason,owner_key:owner.owner_key,session_id:owner.session_id};
      const {event}=await request('feature-schedule',{session:owner.session_id,request:normalized});
      await reconcile();
      return {task_id:event.id,session_id:event.session,feature_id:value.feature_id,event_id:value.event_id,status:active.has(event.state)?'active':'inactive'};
    },
    async listFeatureFollowups(id){registered(id);return (await request('feature-list',{feature_id:alias(id)})).events.map(row);},
    async cancelFeatureFollowup(id,eventId){registered(id);return request('feature-cancel',{feature_id:alias(id),event_id:eventId});},
    async check(event,inputId,delivery=false){
      if(!event||event.feature_id==='checkin'||!event.feature_id)return true;
      const handler=handlers.get(event.feature_id);if(!handler)return false;
      const value={request:decode(event),owner:ownerFor(event,inputId),task_id:event.id};
      const checked=await (delivery?handler.checkDelivery(value):handler.checkFollowup(value));
      const allowed=checked===true&&handlers.get(event.feature_id)===handler;
      if(!allowed&&!delivery){
        if(handler.isPending?.(value))await bridge.defer(event,'必要状态暂不可核实，稍后复查');
        else await request('feature-cancel',{feature_id:event.feature_id,event_id:event.id});
      }
      return allowed;
    },
    async defer(event,reason='用户消息优先，回访稍后执行'){
      const handler=registered(event.feature_id);
      if(!handler.defer)return;
      const result=await request('feature-defer',{feature_id:event.feature_id,event_id:event.id,reason});
      if(result.deferred){await handler.defer({request:decode(event),owner:ownerFor(event),task_id:event.id});}
    },
    has(id){return handlers.has(alias(id));},
    methodAllowed(agent){const input=turns.get(agent);return input?.input_kind==='user'||agent.__telosFeature==='habit_coach';},
  };
  return bridge;
}
