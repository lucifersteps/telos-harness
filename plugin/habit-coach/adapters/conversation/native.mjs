import {isAbsolute,resolve} from 'node:path';

const informationOnly=new Set(['working-directory','model-selection']);
const validText=value=>typeof value==='string'&&value.length>0;

/**
 * DSH's public agent inbox events already carry the live Agent and source.
 * Local operator configuration binds the dataset to an ORIGINAL workspace or
 * exact sessions. Mutable cwd, tool call IDs and model arguments are not identity.
 */
export class NativeConversationContext {
  constructor(ctx,config={}) {
    this.config=config;this.sources=new WeakMap();this.sessionAgents=new WeakMap();
    this.disposed=false;this.disposers=[];
    const native=config.native_context??{};
    if(!native||typeof native!=='object'||Array.isArray(native))throw new Error('INVALID_NATIVE_CONTEXT_CONFIG');
    const paths=native.workspace_paths??[],sessions=native.session_ids??[];
    if(!Array.isArray(paths)||paths.some(path=>!validText(path)||!isAbsolute(path)))throw new Error('INVALID_NATIVE_WORKSPACE_PATHS');
    if(!Array.isArray(sessions)||sessions.some(id=>!validText(id)))throw new Error('INVALID_NATIVE_SESSION_IDS');
    this.workspaces=new Set(paths.map(path=>resolve(path)));
    this.sessions=new Set(sessions);
    this.disposers.push(ctx.on('agent/inbox/claimed',({agent,message})=>this.observeInputs(agent,[message])));
    // Hot-enable midway through a turn can miss inbox/claimed. The public
    // pre-step payload contains that step's claimed inputs, never copied history.
    this.disposers.push(ctx.on('agent/pre-step',async({agent,messages},next)=>{
      this.observeInputs(agent,messages??[]);return next();
    }));
    this.disposers.push(ctx.on('session/event',(session,event)=>{
      if(event.type==='turn/start'||event.type==='turn/end')this.clearSession(session);
    }));
    this.disposers.push(ctx.on('agent/disposed',({agent})=>{if(agent)this.sources.delete(agent);}));
  }
  authorizedAgent(agent) {
    const session=agent?.session;
    if(!session||!validText(session.id))return false;
    if(this.sessions.has(session.id))return true;
    const original=session.header?.cwd;
    return validText(original)&&isAbsolute(original)&&this.workspaces.has(resolve(original));
  }
  observeInputs(agent,messages) {
    if(this.disposed||!this.authorizedAgent(agent))return;
    for(const message of messages) {
      if(informationOnly.has(message?.source?.kind))continue;
      if(!validText(message?.id)){this.sources.delete(agent);continue;}
      // A tool-jobs notice is still machine input. Unknown sources fail closed
      // as machine; only DSH's explicit user source can authorize a decision.
      this.sources.set(agent,{source_event_id:message.id,input_kind:message.source?.kind==='user'?'user':'machine'});
      let agents=this.sessionAgents.get(agent.session);
      if(!agents)this.sessionAgents.set(agent.session,agents=new Set());
      agents.add(agent);
    }
  }
  clearSession(session) {
    for(const agent of this.sessionAgents.get(session)??[])this.sources.delete(agent);
    this.sessionAgents.delete(session);
  }
  resolveOwner(exec) {
    if(this.disposed)throw new Error('NATIVE_CONTEXT_DISPOSED');
    if(!validText(this.config.owner_key))throw new Error('AUTHORIZED_OWNER_NOT_CONFIGURED');
    const agent=exec?.agent;
    if(!this.authorizedAgent(agent))throw new Error('DSH_SESSION_NOT_AUTHORIZED: bind the original workspace or session locally');
    const input=this.sources.get(agent);
    if(!input)throw new Error('DSH_CURRENT_INPUT_REQUIRED: continue with a new conversation input');
    return {owner_key:this.config.owner_key,session_id:agent.session.id,...input,
      timezone:this.config.timezone??'Asia/Shanghai',mode:'dsh-native'};
  }
  diagnostics() {
    return {mode:'dsh-native',configured:!!this.config.owner_key&&(this.workspaces.size>0||this.sessions.size>0),
      workspace_binding_count:this.workspaces.size,session_binding_count:this.sessions.size,
      source:'DSH agent/inbox/claimed + agent/pre-step',uses_mutable_working_directory:false};
  }
  dispose() {
    if(this.disposed)return;this.disposed=true;
    for(const dispose of this.disposers.splice(0))dispose();
    this.sources=new WeakMap();this.sessionAgents=new WeakMap();
  }
}
