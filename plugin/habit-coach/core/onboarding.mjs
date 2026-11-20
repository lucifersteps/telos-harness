// One useful question at a time. This describes knowledge gaps, not permission
// to invent a user preference, an accepted plan or a verified Streaks capability.
import {scheduleLabel} from './schedule.mjs';
export function onboardingPlan(plans=[]) {
  const latest=plans.reduce((current,revision)=>!current||revision.version>current.version?revision:current,null);
  return {...latest?.plan};
}
const known=value=>typeof value==='string'&&value.trim().length>0;
export function onboardingContext({habit=null,plans=[]}={}) {
  const plan=onboardingPlan(plans),setup=habit?.onboarding??{};
  if(!known(plan.frequency)&&habit?.requested_schedule)plan.frequency=scheduleLabel(habit.requested_schedule);
  const result=(stage,next_question,missing_information,next_action='ask_user')=>({stage,next_question,missing_information,next_action,can_coach_without_streaks:true,needs_binding:!habit?.provider_binding&&!habit?.management_binding,known_plan:plan});
  if(!habit) return result('direction','你想先养成什么习惯？为什么这件事对你重要？',['name','direction']);
  if(!known(plan.reason)&&!known(plan.direction)) return result('direction',`你希望通过「${habit.name}」改善什么？为什么在意这件事？`,['direction']);
  if(!known(plan.minimum_action)) return result('minimum_action',`「${habit.name}」最忙时也愿意做的最小版本是什么？完成这个版本就可以结束。`,['minimum_action']);
  if(!known(plan.completion_criteria)) return result('minimum_action','做到什么就算完成这个最小版本？完成后可以直接停下。',['completion_criteria']);
  if(!known(plan.cue)) return result('cue_environment','你想把它接在哪个已有的稳定行为之后，或安排在什么具体时机？',['cue']);
  const accepted=plans.some(p=>p.accepted&&p.version===habit.current_plan_version);
  if(!known(plan.environment)&&!accepted) return result('cue_environment','为了让那时容易开始，需要提前把什么放好，或减少哪一步准备？无需额外准备也可以。',['environment']);
  if(!known(plan.frequency))return result('frequency','你希望每天做、固定在星期几，还是每周任选几天？',['frequency']);
  // Agreement and real practice do not depend on an App task or shortcuts.
  if(!accepted) return result('plan_confirmation','这个最小行为和触发安排适合你吗？确认后就可以约定一次真实尝试，完成最小版本即可结束。',['accepted_plan'],'confirm_plan');
  if(habit.management_binding)return result('app_linked',null,[],'continue_coaching');
  if(!habit.provider_binding&&setup.binding_deferred===true)return result('coaching_only',null,[],'continue_coaching');
  if(!habit.provider_binding) {
    if(!setup.streaks_task_exists) return result('streaks_task',`Streaks 里已经有对应「${habit.name}」的任务了吗？没有也可以先继续制定习惯计划。`,['streaks_task_exists']);
    if(setup.streaks_task_exists==='unsure')return result('binding_ready','你想现在一起查看 Streaks 里是否有对应任务，还是先试做一次、稍后再连接？',['provider_binding'],'inspect_streaks_tasks');
    if(setup.streaks_task_exists==='no')return result('binding_ready','你想先试做一次，还是现在按约定的名称和频次在 Streaks 里创建习惯？',['provider_binding'],'check_creation_capability_then_create');
    if(setup.streaks_task_exists==='yes'&&!known(setup.streaks_task_name)) return result('streaks_task','这个已有任务在 Streaks 里叫什么名字？',['streaks_task_name']);
  }
  if(!habit.provider_binding&&setup.day_start_confirmed!==true) return result('day_start','Streaks 当前的“每日起点”是几点？请按 App 的现有设置确认；也可以先练习，稍后再连接。',['day_start_confirmed']);
  if(!habit.provider_binding) return result('binding_ready','任务和每日起点已确认。现在继续核对读取、记录快捷指令并连接，还是先试做一次？',['provider_binding'],'verify_and_bind_existing_task');
  return result('ready',null,[],'continue_coaching');
}
