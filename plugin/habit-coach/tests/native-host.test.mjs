import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,symlink} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Repository} from '../storage/repository.mjs';
import {StreaksAdapter} from '../adapters/streaks/index.mjs';

let modules,runtimeUnavailable;
try {
  modules=await Promise.all([
    import('@deepseek-ai/cordis'),import('@deepseek-ai/dsh-system-prompt'),
    import('@deepseek-ai/dsh-tools'),import('@deepseek-ai/dsh-skill'),
    import('@deepseek-ai/dsh-scope')
  ]);
}catch(error){runtimeUnavailable=error;if(process.env.DSH_REQUIRE_HOST_TESTS==='1')throw error;}

test('unmodified Telos inherits standalone habit tools through real DSH without a conversation bridge',async t=>{
  if(!modules)return t.skip(`DSH peer runtime unavailable: ${runtimeUnavailable?.code}`);
  const [{Context},{default:SystemPrompt},{default:Tools},{default:Skills},{createScope,scopeTarget}]=modules;
  let Habit,Adapter=StreaksAdapter;
  if(process.env.DSH_HABIT_TEST_ARCHIVE) {
    const extracted=await mkdtemp(join(tmpdir(),'habit-native-package-'));
    t.after(()=>rm(extracted,{recursive:true,force:true}));
    execFileSync('/usr/bin/tar',['-xzf',resolve(process.env.DSH_HABIT_TEST_ARCHIVE),'-C',extracted]);
    await symlink(resolve(import.meta.dirname,'../node_modules'),join(extracted,'node_modules'));
    Habit=await import(pathToFileURL(join(extracted,'package/plugin/index.mjs')));
    ({StreaksAdapter:Adapter}=await import(pathToFileURL(join(extracted,'package/adapters/streaks/index.mjs'))));
  } else Habit=await import('../plugin/index.mjs');
  const telosModule=resolve(process.env.DSH_TELOS_SOURCE??join(import.meta.dirname,'../../..'),'plugin/host-tools.mjs');
  const {mountHostTools}=await import(pathToFileURL(telosModule));
  const temporary=await mkdtemp(join(tmpdir(),'habit-native-host-'));
  const dataDir=join(temporary,'data'),workspace=join(temporary,'authorized-workspace');
  const owner_key='telos:'+'a'.repeat(64);
  let live;
  const options={dataDir,owner_key,native_context:{workspace_paths:[workspace]},onReady:value=>{live=value;}};
  const ctx=new Context(),fibers=[],scopes=[];
  const add=async(plugin,config)=>{const fiber=ctx.plugin(plugin,config);fibers.push(fiber);await fiber;return fiber;};
  t.after(async()=>{
    for(const fiber of fibers.reverse())await fiber.dispose();
    for(const scope of scopes.reverse())await scope.dispose();
    await rm(temporary,{recursive:true,force:true});
  });
  await add(SystemPrompt,{includeHarnessIdentity:false,personaPrefix:'Existing Telos persona'});
  await add(Tools);
  if(typeof ctx.tools.setExecutor==='function')await add(await import('@deepseek-ai/dsh-tool-executor-native'));
await add(Skills);
  const host=await add({name:'unmodified-telos-host-fixture',inject:['tools','systemPrompt'],apply(host){
    host.tools.register({name:'host_probe',description:'Independent host tool',parameters:{type:'object',properties:{},additionalProperties:false},
      output:{schema:{type:'object',additionalProperties:true},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},execute:async()=>({preserved:true})});
  }});
  async function makeAgent(id,cwd) {
    const agent={session:{id,header:{cwd}}};
    const scope=createScope(host.ctx,agent);scopes.push(scope);agent.ctx=scope.ctx;
    // Execute the actual unmodified Telos tool inheritance/policy code. It
    // neither imports nor registers habit tools; the global DSH plugin does.
    await mountHostTools(scope.ctx,agent);
    return agent;
  }
  const agent=await makeAgent('native-chat-1',workspace);
  const otherChat=await makeAgent('native-chat-2',workspace);
  const outsider=await makeAgent('unrelated-chat',join(temporary,'other-workspace'));
  const input=(caller,id,kind='user')=>ctx.emit(scopeTarget(caller,caller),'agent/inbox/claimed',{agent:caller,message:{id,source:{kind},content:[{type:'text',text:'habit input'}]},turn:1});
  const execute=async(caller,name,args={})=>{
    const signal=new AbortController().signal;
    if(typeof ctx.tools.setExecutor==='function')return (await ctx.tools.execute({calls:[{id:'call-'+name,name,arguments:JSON.stringify(args)}],agent:caller,signal})).results[0].result;
    return ctx.tools.execute({name,arguments:args,callId:'call-'+name,agent:caller,signal});
  };
  const value=result=>{assert.equal(result.isError,false,JSON.stringify(result));return result.value??JSON.parse(result.content.find(part=>part.type==='text').text);};
  let plugin=await add(Habit,options);
  assert.equal(ctx.get('conversationCapabilities'),undefined);
  assert.equal(agent.ctx.get('conversationCapabilities'),undefined);
  const names=ctx.tools.schemas(agent).map(tool=>tool.name);
  for(const name of ['habit_context','habit_setup','habit_plan','habit_record','habit_review','habit_pause','habit_resume','habit_diagnostics','habit_streaks'])assert.ok(names.includes(name),name);
  assert.deepEqual(value(await execute(agent,'host_probe')),{preserved:true});
  input(agent,'start');
  const empty=value(await execute(agent,'habit_context'));
  assert.equal(empty.habit,null);assert.ok(empty.onboarding.next_question);
  const initialPrompt=await ctx.systemPrompt.assemble({scope:agent,agent});
  assert.ok(initialPrompt.contexts.some(part=>part.name==='habit-coach:current'&&JSON.parse(part.text).onboarding.stage==='direction'));
  assert.ok(initialPrompt.sections.some(part=>part.text==='Existing Telos persona'));
  const setup=value(await execute(agent,'habit_setup',{name:'每天写冥想手记',answers:{streaks_task_exists:'no'}}));
  assert.equal(setup.app_updated,false);
  const managementUnavailable=value(await execute(agent,'habit_streaks',{action:'create',schedule:{kind:'daily'}}));
  assert.equal(managementUnavailable.app_updated,false);assert.equal(managementUnavailable.error,'STREAKS_SCHEDULE_OR_ACTION_NOT_VERIFIED');
  assert.equal((await execute(outsider,'habit_streaks',{action:'create',schedule:{kind:'daily'}})).isError,true);
  input(agent,'wish');
  const proposal=value(await execute(agent,'habit_plan',{plan:{direction:'回看冥想体验',frequency:'daily'}}));
  assert.equal(proposal.onboarding.stage,'minimum_action');
  input(agent,'minimum');
  value(await execute(agent,'habit_plan',{plan:{minimum_action:'写一句',completion_criteria:'一句即完成'}}));
  input(agent,'accepted');
  const saved=value(await execute(agent,'habit_plan',{plan:{cue:'晨间冥想后',environment:'笔记本放在坐垫旁'},accepted:true}));
  assert.equal(saved.revision.accepted,true);
  const stateFacts=[];
  agent.ctx.provide('telosCurrentState',{observe:(name,facts)=>stateFacts.push({name,facts})});
  await ctx.systemPrompt.assemble({scope:agent,agent});
  assert.equal(stateFacts.at(-1).name,'habit-coach:current');
  assert.equal(stateFacts.at(-1).facts[saved.habit.habit_id].plan.accepted,true);
  input(otherChat,'cross-session');
  const restored=value(await execute(otherChat,'habit_context'));
  assert.equal(restored.habit.habit_id,saved.habit.habit_id);
  assert.equal(restored.plan.plan.minimum_action,'写一句');
  input(otherChat,'feedback');
  assert.equal(value(await execute(otherChat,'habit_record',{action:'feedback',attempted:true,experience:'写了一句'})).app_updated,false);
  assert.equal(value(await execute(otherChat,'habit_context')).coach.phase,'practicing');
  input(outsider,'outsider');
  assert.equal((await execute(outsider,'habit_context')).isError,true);
  assert.equal((await execute(agent,'habit_setup',{name:'other',owner_key:'attacker'})).isError,true);
  input(agent,'machine','schedule');
  assert.equal((await execute(agent,'habit_plan',{plan:{},accepted:true})).isError,true);
  assert.equal((await execute(agent,'habit_record',{action:'complete'})).isError,true);
  input(agent,'followup');
  const before=value(await execute(agent,'habit_context')).followups;
  const unavailable=value(await execute(agent,'habit_followup',{reason:'明天回顾',due_at:'2035-01-01T10:00:00+08:00'}));
  assert.equal(unavailable.ok,false);
  assert.match(JSON.stringify(unavailable),/unavailable|unsupported|optional|not.available|capability/i);
  assert.deepEqual(value(await execute(agent,'habit_context')).followups,before);
  const diagnostics=value(await execute(agent,'habit_diagnostics'));
  assert.equal(diagnostics.owner_authorized,true);
  assert.equal(ctx.get('conversationCapabilities'),undefined);
  // Stop/reopen the feature; no replacement or import of Telos is involved.
  await plugin.dispose();
  const repository=new Repository({path:join(dataDir,'habit-coach.sqlite')});
  assert.deepEqual(repository.listAllFollowups(),[]);
  repository.setBinding(owner_key,saved.habit.habit_id,{version:1,timezone:'Asia/Shanghai',day_start:'00:00',target:{name:'每天写冥想手记',kind:'positive',frequency:'daily',target:1}});
  repository.close();
  let dispatches=0;
  const prior={capabilities:Adapter.prototype.capabilities,complete:Adapter.prototype.complete};
  Adapter.prototype.capabilities=()=>({read:true,complete:true,history:false,today_only:true,lifecycle_read:false});
  Adapter.prototype.complete=async(_binding,{day})=>{dispatches++;return {status:'applied',dispatched:true,before:{day,status:'incomplete'},after:{day,status:'complete'}};};
  t.after(()=>Object.assign(Adapter.prototype,prior));
  plugin=await add(Habit,options);
  input(agent,'actual-completion');
  const completed=value(await execute(agent,'habit_record',{action:'complete'}));
  assert.equal(completed.app_updated,true);assert.equal(dispatches,1);
  const repeated=value(await execute(agent,'habit_record',{action:'complete'}));
  assert.equal(repeated.replayed,true);assert.equal(dispatches,1);
  assert.equal(ctx.get('conversationCapabilities'),undefined);
  // Multi-habit routing through the exact host tool schemas, not direct calls.
  input(agent,'add-gym');
  const gym=value(await execute(agent,'habit_setup',{action:'create',name:'健身',schedule:{kind:'weekly_times',count:2}}));
  assert.notEqual(gym.habit.habit_id,saved.habit.habit_id);
  assert.equal(gym.app_updated,false);
  const multi=value(await execute(agent,'habit_context'));
  assert.equal(multi.selection_required,true);assert.equal(multi.habits.length,2);
  const multiPrompt=await ctx.systemPrompt.assemble({scope:agent,agent});
  assert.ok(multiPrompt.contexts.some(part=>part.name==='habit-coach:current'&&JSON.parse(part.text).habits.length===2));
  assert.ok(multiPrompt.sections.some(part=>part.name==='habit-coach:method'&&part.text.includes('weekly_times')));
  input(agent,'gym-frequency');
  value(await execute(agent,'habit_plan',{habit_id:gym.habit.habit_id,plan:{frequency:'每周两次'}}));
  const old=value(await execute(agent,'habit_context',{habit_id:saved.habit.habit_id}));
  assert.equal(old.habit.name,'每天写冥想手记');assert.equal(old.plan.plan.frequency,'daily');
  const blocked=value(await execute(agent,'habit_streaks',{action:'create',habit_id:gym.habit.habit_id,name:'健身',schedule:{kind:'weekly_times',count:2}}));
  assert.equal(blocked.app_updated,false);assert.equal(blocked.local_saved,true);
  assert.equal(dispatches,1);
  // Actual rc.5 tool-schema execution for unbound Streaks history; synthetic export only.
  live.service.management={config:{shortcuts:{inspect:{protocol:'streaks-backup-v2'}}},capabilities:()=>({inspect:true}),
    run:async action=>{assert.equal(action,'inspect');return {app:'11.5.3.26189',version:2,tasks:[{id:'aaaaaaaa-2222-4444-8888-123456781234',t:'unbound task',st:'N',log:[{d:20261119,t:2}]}]};}};
  input(agent,'read-app-history');
  const history=value(await execute(agent,'habit_tasks',{action:'history',start:'2026-11-19',end:'2026-11-19'}));
  assert.equal(history.records[0].status,'complete');assert.equal(history.app_updated,false);
  assert.equal((await execute(outsider,'habit_tasks',{action:'history'})).isError,true);
  await plugin.dispose();
  assert.equal(ctx.tools.schemas(agent).some(tool=>tool.name.startsWith('habit_')),false);
  assert.deepEqual(value(await execute(agent,'host_probe')),{preserved:true});
  assert.equal((await ctx.systemPrompt.assemble({scope:agent,agent})).contexts.some(part=>part.name.startsWith('habit-coach:')),false);
});
