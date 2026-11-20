// A small current-state view. Full plans, evidence, methods and diagnostic
// details stay available through habit_context; no history is rewritten here.
const pick=(value,keys)=>Object.fromEntries(keys.filter(key=>value?.[key]!==undefined).map(key=>[key,value[key]]));
const revision=value=>value?pick(value,['version','accepted','plan']):null;
// Optional Telos state-history contribution. Ordinary DSH hosts still receive
// the same context; transient diagnostics and calendar rollovers are excluded.
export function habitHistoryFacts(state) {
  if(!state.habit?.id)return {};
  return {[state.habit.id]:{name:state.habit.name,lifecycle:state.habit.lifecycle,
    plan:state.plan??null,proposal:state.proposal??null,coach:state.coach??null}};
}
export function habitContextView(current,automaticFollowup) {
  const state={feature:'habit-coach',habits:current.habits,selection_required:current.selection_required,
    task_actions:current.task_actions,management_capabilities:current.management_capabilities,
    automatic_followup:pick(automaticFollowup,['available','provider','code']),
    onboarding:pick(current.onboarding,['stage','next_action','next_question','missing_information','needs_binding'])};
  if(!current.habit)return state;
  return {...state,habit:{id:current.habit.habit_id,name:current.habit.name,lifecycle:current.habit.lifecycle},
    plan:revision(current.plan),proposal:revision(current.latest_proposal),
    coach:pick(current.coach,['phase','current_focus','missing_information','pending_question','hypotheses','next_step','last_review']),
    habit_day:current.habit_day,app_capabilities:current.capabilities,
    completion_targets:current.completion_targets,
    streaks_task:current.habit.management_binding?pick(current.habit.management_binding,['task_id','name','schedule','selected_existing']):null,
    unresolved_operations:current.pending_operations.map(o=>pick(o,['operation_id','action','day','status']))};
}
export function stableContext(value) {
  return JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)
    ?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
}
