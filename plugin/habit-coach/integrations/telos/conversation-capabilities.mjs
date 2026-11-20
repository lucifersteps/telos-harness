// Generic Telos port: no habit rules, model loop, timers or WeChat queue.
import {basename,resolve} from 'node:path';

const PREFIX='telos_feature_followup_v1:';
const textOf=message=>(message.content??[]).filter(part=>part.type==='text').map(part=>part.text).join('\n');
const fail=message=>{throw new Error(message);};
const required=(value,name)=>typeof value==='string'&&value.length>0&&value.length<=1024?value:fail(`Invalid ${name}`);
export function decodeFeaturePrompt(prompt) {
  if(typeof prompt!=='string'||!prompt.startsWith(PREFIX))return null;
  const request=JSON.parse(prompt.slice(PREFIX.length));
  for(const key of ['feature_id','event_id','habit_id','owner_key','session_id','due_at','reason'])required(request[key],key);
  if(!Number.isSafeInteger(request.plan_version)||request.plan_version<1)fail('Invalid plan_version');
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(request.due_at)||!Number.isFinite(Date.parse(request.due_at)))fail('Invalid due_at: absolute timestamp with time zone required');
  return request;
}

export function createConversationCapabilities({schedule,timezone='Asia/Shanghai'}) {
  const agents=new WeakMap(),features=new Map();let chain=Promise.resolve();
  let readyResolve,readyReject;
  const ready=new Promise((resolve,reject)=>{readyResolve=resolve;readyReject=reject;});
  ready.catch(()=>{}); // A failed host may have no pending feature requests.
  async function nativeSchedule() {
    const native=schedule();if(native)return native;
    let timer;
    try {return await Promise.race([ready,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Telos schedule readiness timed out')),15000);})]);}
    finally {clearTimeout(timer);}
  }
  const serial=fn=>{const task=chain.then(fn);chain=task.catch(()=>{});return task;};
  const bridge={
    version:1,
    setScheduleReady(native){if(!native)fail('Native schedule missing');readyResolve(native);},
    setScheduleFailed(error){readyReject(error);},
    bindAgent(agent,directory) {
      // memory-profile has already validated platform/tenant/user ownership.
      const identity=basename(resolve(directory));
      if(!/^[a-f0-9]{64}$/.test(identity))fail('Unrecognized trusted personal directory');
      agents.set(agent,{owner_key:`telos:${identity}`,session_id:agent.session.id,timezone});
      return ()=>agents.delete(agent);
    },
    observeInputs(agent,messages) {
      const identity=agents.get(agent);if(!identity)fail('Unbound conversation');
      for(const message of messages) {
        if(!message.id||!['user','schedule','tool-jobs'].includes(message.source?.kind))continue;
        identity.source_event_id=message.id;
        identity.input_kind=message.source.kind==='user'?'user':'machine';
      }
    },
    resolveOwner(exec) {
      const identity=agents.get(exec?.agent);
      if(!identity?.source_event_id)fail('No trusted conversation input');
      return {...identity};
    },
    registerFeature(featureId,handler) {
      required(featureId,'feature_id');
      if(typeof handler?.checkFollowup!=='function')fail('Feature admission callback required');
      if(features.has(featureId))fail('Feature already registered');
      features.set(featureId,handler);
      return ()=>{if(features.get(featureId)===handler)features.delete(featureId);};
    },
    async scheduleFollowup(request,exec) {
      const owner=bridge.resolveOwner(exec);
      if(owner.input_kind!=='user')fail('Follow-up agreements require human input');
      if(!features.has(request.feature_id))fail('Feature is disabled');
      // Owner and recipient are host-derived; request cannot select either.
      const normalized={feature_id:request.feature_id,event_id:request.event_id,
        habit_id:request.habit_id,plan_version:request.plan_version,due_at:request.due_at,
        reason:request.reason,owner_key:owner.owner_key,session_id:owner.session_id};
      decodeFeaturePrompt(PREFIX+JSON.stringify(normalized));
      return serial(async()=>{
        exec.signal?.throwIfAborted();
        const records=await (await nativeSchedule()).catalog();
        const previous=records.find(record=>{
          if(record.sessionId!==owner.session_id)return false;
          let parsed;try{parsed=decodeFeaturePrompt(record.prompt);}catch{return false;}
          return parsed?.feature_id===normalized.feature_id&&parsed.event_id===normalized.event_id&&parsed.owner_key===owner.owner_key;
        });
        if(previous) {
          if(previous.prompt!==PREFIX+JSON.stringify(normalized))fail('Follow-up event is already bound to different parameters');
          return {task_id:previous.id,session_id:owner.session_id,feature_id:normalized.feature_id,event_id:normalized.event_id,status:previous.status,recovered:true};
        }
        const record=await (await nativeSchedule()).create(owner.session_id,{title:`${normalized.feature_id} follow-up`,
          prompt:PREFIX+JSON.stringify(normalized),at:normalized.due_at},exec.signal);
        return {task_id:record.id,session_id:owner.session_id,feature_id:normalized.feature_id,event_id:normalized.event_id,status:'active'};
      });
    },
    async cancelFollowup(handle,exec) {
      const owner=bridge.resolveOwner(exec);
      if(handle.session_id!==owner.session_id)fail('Follow-up belongs to another conversation');
      return serial(async()=>{
        const record=(await (await nativeSchedule()).catalog()).find(row=>row.id===handle.task_id&&row.sessionId===owner.session_id);
        if(!record)return {task_id:handle.task_id,deleted:false};
        const request=decodeFeaturePrompt(record.prompt);
        if(request?.feature_id!==handle.feature_id||request.owner_key!==owner.owner_key||request.event_id!==handle.event_id)fail('Follow-up ownership mismatch');
        return (await nativeSchedule()).delete({sessionId:owner.session_id,id:record.id},exec.signal);
      });
    },
    async listFollowups(exec) {
      const owner=bridge.resolveOwner(exec),rows=await (await nativeSchedule()).catalog();
      return rows.filter(row=>row.sessionId===owner.session_id).flatMap(row=>{
        let request;try{request=decodeFeaturePrompt(row.prompt);}catch{return [];}
        return request?.owner_key===owner.owner_key?[{...row,request}]:[];
      });
    },
    async listFeatureFollowups(featureId) {
      if(!features.has(featureId))fail('Feature is disabled');
      return (await (await nativeSchedule()).catalog()).flatMap(row=>{
        let request;try{request=decodeFeaturePrompt(row.prompt);}catch{return [];}
        return request?.feature_id===featureId&&request.session_id===row.sessionId?[{...row,request}]:[];
      });
    },
    async cancelFeatureFollowup(featureId,taskId) {
      if(!features.has(featureId))fail('Feature is disabled');
      return serial(async()=>{
        const row=(await (await nativeSchedule()).catalog()).find(row=>row.id===taskId);
        if(!row)return {task_id:taskId,deleted:false};
        let request;try{request=decodeFeaturePrompt(row.prompt);}catch{fail('Not a feature task');}
        if(request?.feature_id!==featureId||request.session_id!==row.sessionId)fail('Feature task ownership mismatch');
        return (await nativeSchedule()).delete({sessionId:row.sessionId,id:taskId});
      });
    },
    async assertTaskEditable(sessionId,taskId) {
      const row=(await (await nativeSchedule()).catalog()).find(row=>row.id===taskId&&row.sessionId===sessionId);
      if(row?.prompt?.startsWith(PREFIX))fail('Feature-owned follow-up: use the owning feature tools to change its plan or time');
    },
    async admitMessage(sessionId,message) {
      if(message.source?.kind!=='schedule')return true;
      // Native v0.2.1-rc.2 framing. Feature tasks are intentionally one-shot.
      const line=textOf(message).split('\n').find(line=>line.startsWith('schedule_id_json: '));
      if(!line)return true;
      let id;try{id=JSON.parse(line.slice('schedule_id_json: '.length));}catch{return false;}
      const record=(await (await nativeSchedule()).catalog()).find(row=>row.id===id&&row.sessionId===sessionId);
      if(!record)return false; // Deleted after enqueue: suppress before model.
      let request;try{request=decodeFeaturePrompt(record.prompt);}catch{return false;}
      if(!request)return true;
      if(request.session_id!==sessionId)return false;
      const handler=features.get(request.feature_id);if(!handler)return false;
      return (await handler.checkFollowup({request,owner:{owner_key:request.owner_key,
        session_id:sessionId,source_event_id:message.id,input_kind:'machine',timezone},task_id:id}))===true;
    },
    async assertInputs(agent,messages) {
      for(const message of messages)if(!await bridge.admitMessage(agent.session.id,message))
        fail('Feature follow-up suppressed before model execution');
    },
    // Native scheduler calls followup() synchronously, then awaits sessions.flush().
    // Hold only that call until asynchronous feature admission finishes. Native
    // storage/timers/receipts continue to own all durable delivery state.
    deliveryGate(sessions) {
      const pending=new WeakMap();
      return {
        agent(agent) {
          return {session:agent.session,followup(message){
            if(pending.has(agent.session))fail('Concurrent scheduler delivery');
            pending.set(agent.session,{agent,message});
          }};
        },
        sessions:{async flush(session) {
          const work=pending.get(session);pending.delete(session);
          if(!work)return sessions.flush(session);
          if(await bridge.admitMessage(session.id,work.message))work.agent.followup(work.message);
          // Suppressed messages need no inbox splice, but native still consumes
          // their one-shot task durably, avoiding retry storms after disabling.
          return sessions.flush(session);
        }}
      };
    }
  };
  return bridge;
}
