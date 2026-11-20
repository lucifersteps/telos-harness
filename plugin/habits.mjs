// One embedded instance per Telos runtime, using the existing authorized dataset.
import * as HabitCoach from './habit-coach/plugin/index.mjs';
export async function mountHabits(ctx,options,features) {
  if(!options?.enabled)return {phase:'disabled'};
  if(ctx.tools.get('habit_context'))return {phase:'conflict',error:'独立 habit-coach 插件仍在运行；先停用独立插件，再启用内置习惯模块。'};
  let ready=null;
  const fork=ctx.plugin({name:'telos-habit-module',async apply(scope){
    await HabitCoach.apply(scope,{enabled:true,...(options.data_dir?{dataDir:options.data_dir}:{}),preserveFollowupsOnDispose:true,
      methodAllowed:agent=>features.methodAllowed(agent),onReady:value=>{ready=value;}});
  }});
  // Cordis reports failed plugin application through its fiber; readiness is explicit.
  try {await fork;}catch(error){await fork.dispose();throw error;}
  if(!ready){await fork.dispose();return {phase:'failed',error:'习惯模块未能启动，请检查独立插件占用、配置和数据目录。'};}
  ready.followups.attach(features);
  ctx.effect(()=>()=>fork.dispose());
  return {phase:'ready',owner_configured:!!ready.config.owner_key};
}
