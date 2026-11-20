import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,symlink} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createConversationCapabilities} from '../integrations/telos/conversation-capabilities.mjs';

// Host packages are supplied by DSH, never bundled into this plugin. Local
// flattened-cache checkouts need node --preserve-symlinks for peer resolution.
let modules,unavailable;
try {
  modules=await Promise.all([
    import('@deepseek-ai/cordis'),import('@deepseek-ai/dsh-system-prompt'),
    import('@deepseek-ai/dsh-tools'),import('@deepseek-ai/dsh-skill'),
    import('@deepseek-ai/dsh-scope')
  ]);
}catch(error){unavailable=error;if(process.env.DSH_REQUIRE_HOST_TESTS==='1')throw error;}

test('real DSH ToolRuntime/SystemPrompt/Skills load, enforce trusted owner, persist and unload independently',async t=>{
  if(!modules)return t.skip(`DSH peer runtime unavailable: ${unavailable?.code}; run in host or with local --preserve-symlinks`);
  const [{Context},{default:SystemPrompt},{default:Tools},{default:Skills},{createScope,scopeTarget}]=modules;
  let Habit;
  if(process.env.DSH_HABIT_TEST_ARCHIVE) {
    const extracted=await mkdtemp(join(tmpdir(),'habit-package-host-'));
    t.after(()=>rm(extracted,{recursive:true,force:true}));
    execFileSync('/usr/bin/tar',['-xzf',resolve(process.env.DSH_HABIT_TEST_ARCHIVE),'-C',extracted]);
    // Peer modules belong to the host. All habit code/resources must load from
    // the archive's extracted package, never a source-tree symlink.
    await symlink(resolve(import.meta.dirname,'../node_modules'),join(extracted,'node_modules'));
    Habit=await import(pathToFileURL(join(extracted,'package/plugin/index.mjs')));
  } else Habit=await import('../plugin/index.mjs');
  const directory=await mkdtemp(join(tmpdir(),'habit-host-'));
  const ctx=new Context(),fibers=[];
  const add=async(plugin,options)=>{const fiber=ctx.plugin(plugin,options);fibers.push(fiber);await fiber;return fiber;};
  t.after(async()=>{for(const fiber of fibers.reverse())await fiber.dispose();await rm(directory,{recursive:true,force:true});});
  await add(SystemPrompt,{includeHarnessIdentity:false,personaPrefix:'Independent Telos persona'});await add(Tools);
  if(typeof ctx.tools.setExecutor==='function')await add(await import('@deepseek-ai/dsh-tool-executor-native'));
await add(Skills);
  const schedules=[];
  const bridge=createConversationCapabilities({schedule:()=>({async catalog(){return schedules;}})});
  const host=await add({name:'test-conversation-host',inject:['tools'],apply(host){
    host.provide('conversationCapabilities',bridge);
    host.on('conversation/capabilities-request',callback=>callback(bridge));
    host.tools.register({name:'host_probe',description:'Unrelated host capability',parameters:{type:'object',properties:{},additionalProperties:false},
      output:{schema:{type:'object',additionalProperties:true},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},execute:async()=>({host:true})});
  }});
  const agent={session:{id:'trusted-chat'}};
  const scope=createScope(host.ctx,agent);t.after(()=>scope.dispose());agent.ctx=scope.ctx;
  const identity='a'.repeat(64),owner_key=`telos:${identity}`;
  bridge.bindAgent(agent,`/test/users/${identity}`);
  // Match patched Telos: claimed messages are observed before prompt assembly.
  agent.ctx.on('agent/inbox/claimed',({message})=>bridge.observeInputs(agent,[message]));
  const input=(id,kind='user')=>ctx.emit(scopeTarget(agent,agent),'agent/inbox/claimed',{message:{id,source:{kind}},turn:1});
  const execute=async(name,args,caller=agent)=>{
    const signal=new AbortController().signal;
    if(typeof ctx.tools.setExecutor==='function')return (await ctx.tools.execute({calls:[{id:'call-'+name,name,arguments:JSON.stringify(args)}],agent:caller,signal})).results[0].result;
    return ctx.tools.execute({name,arguments:args,callId:'call-'+name,agent:caller,signal});
  };
  const value=result=>{assert.equal(result.isError,false,JSON.stringify(result));return result.value??JSON.parse(result.content.find(part=>part.type==='text').text);};
  let plugin=await add(Habit,{dataDir:directory,owner_key});
  assert.equal(ctx.tools.schemas(agent).filter(tool=>tool.name.startsWith('habit_')).length,Object.keys(Habit.schemas).length);
  assert.ok((await ctx.skills.list({scope:agent,cwd:directory})).some(skill=>skill.name==='habit-coach'));
  input('human-start');
  const empty=value(await execute('habit_context',{}));
  assert.equal(empty.habit,null);
  assert.equal(empty.onboarding.stage,'direction');
  assert.ok(empty.onboarding.next_question.includes('习惯'));
  assert.equal(empty.onboarding.can_coach_without_streaks,true);
  const first=await ctx.systemPrompt.assemble({scope:agent,agent});
  assert.ok(first.contexts.some(context=>context.name==='habit-coach:current'&&JSON.parse(context.text).onboarding.stage==='direction'));
  assert.equal((await execute('habit_setup',{name:'阅读',owner_key:'other'})).isError,true);
  const setup=value(await execute('habit_setup',{name:'阅读'}));
  assert.equal(setup.habit.name,'阅读');
  assert.equal(setup.app_updated,false);
  assert.equal(value(await execute('habit_context',{})).plan,null);
  input('human-direction');
  const partial=value(await execute('habit_plan',{plan:{direction:'保持阅读'},accepted:false}));
  assert.equal(partial.revision.accepted,false);
  assert.equal(partial.app_updated,false);
  const draft=value(await execute('habit_context',{}));
  assert.equal(draft.plan,null);
  assert.equal(draft.onboarding.stage,'minimum_action');
  assert.equal(draft.coach.pending_question,draft.onboarding.next_question);
  assert.equal(draft.capabilities.complete,false);
  assert.deepEqual(schedules,[]);
  // Conversationally collected partial state survives restart without CLI
  // preselecting a habit, completing a full plan or setting up Streaks.
  await plugin.dispose();plugin=await add(Habit,{dataDir:directory,owner_key});
  const resumedDraft=value(await execute('habit_context',{}));
  assert.equal(resumedDraft.habit.name,'阅读');
  assert.equal(resumedDraft.latest_proposal.plan.direction,'保持阅读');
  assert.equal(resumedDraft.coach.pending_question,draft.coach.pending_question);
  input('human-plan-accepted');
  const plan={direction:'保持阅读',minimum_action:'读一页',completion_criteria:'读完一页即可停',cue:'刷牙后',frequency:'daily'};
  assert.equal((await execute('habit_plan',{name:'阅读',plan,accepted:'false'})).isError,true);
  assert.equal((await execute('habit_plan',{name:'阅读',plan,accepted:true,owner_key:'other'})).isError,true);
  assert.equal((await execute('habit_plan',{name:'阅读',plan,accepted:true,coach:{hypotheses:'not-an-array'}})).isError,true);
  assert.equal((await execute('habit_record',{action:'feedback',attempted:'false'})).isError,true);
  const saved=value(await execute('habit_plan',{name:'阅读',plan,accepted:true}));
  assert.equal(saved.revision.accepted,true);
  const assembly=await ctx.systemPrompt.assemble({scope:agent,agent});
  assert.ok(assembly.contexts.some(context=>context.name==='habit-coach:current'&&context.text.includes('读一页')));
  assert.ok(assembly.sections.some(context=>context.name==='habit-coach:method'&&context.text.includes('最小')));
  assert.equal(assembly.contexts.some(context=>context.name==='habit-coach:method'),false);
  const repeat=await ctx.systemPrompt.assemble({scope:agent,agent});
  assert.deepEqual(repeat.contexts,assembly.contexts);
  assert.deepEqual(repeat.sections,assembly.sections);
  const compact=JSON.parse(assembly.contexts.find(context=>context.name==='habit-coach:current').text);
  assert.equal(compact.plan.accepted,true);assert.equal(compact.plan.plan.minimum_action,'读一页');
  assert.equal(compact.plan.source_event_id,undefined);
  assert.equal(compact.coach.source_event_id,undefined);
  assert.equal(compact.onboarding.known_plan,undefined);
  const detailed=value(await execute('habit_context',{}));
  assert.ok(detailed.method);assert.ok(detailed.plan.source_event_id);
  assert.ok(assembly.sections.some(section=>section.text==='Independent Telos persona'));
  input('human-defers-binding');
  const deferred=value(await execute('habit_setup',{answers:{binding_deferred:true}}));
  assert.equal(deferred.app_updated,false);
  const coachingOnly=value(await execute('habit_context',{}));
  assert.equal(coachingOnly.onboarding.stage,'coaching_only');
  assert.equal(coachingOnly.capabilities.complete,false);
  const desktop={session:{id:'desktop-chat'},ctx};
  assert.equal((await execute('habit_context',{},desktop)).isError,true);
  const other={session:{id:'other-owner'},ctx:agent.ctx};bridge.bindAgent(other,`/test/users/${'b'.repeat(64)}`);
  bridge.observeInputs(other,[{id:'other-input',source:{kind:'user'}}]);
  assert.equal((await execute('habit_context',{},other)).isError,true);
  input('machine-start','schedule');
  assert.equal((await execute('habit_plan',{plan,accepted:true})).isError,true);
  assert.equal((await execute('habit_setup',{answers:{streaks_task_exists:'yes'}})).isError,true);
  input('human-return');
  assert.equal(value(await execute('habit_context',{})).plan.version,saved.revision.version);
  await plugin.dispose();
  assert.equal(ctx.tools.schemas(agent).filter(tool=>tool.name.startsWith('habit_')).length,0);
  assert.ok(ctx.tools.get('host_probe',agent));
  assert.equal((await ctx.skills.list({scope:agent,cwd:directory})).some(skill=>skill.name==='habit-coach'),false);
  const after=await ctx.systemPrompt.assemble({scope:agent,agent});
  assert.equal(after.contexts.some(context=>context.name.startsWith('habit-coach:')),false);
  const reenabled=await add(Habit,{dataDir:directory,owner_key});
  assert.equal(value(await execute('habit_context',{})).plan.version,saved.revision.version);
  // Discovery request lets hot re-enable register again without restarting host.
  assert.deepEqual(await bridge.listFeatureFollowups('dsh-habit-coach'),[]);
  await reenabled.dispose();
});
