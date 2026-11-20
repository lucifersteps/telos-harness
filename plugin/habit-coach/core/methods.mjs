// Product modules derived from Atomic Habits. They are not a prescribed nine-step method in the book.
export const PHASES = ['discovering','designing','trial','practicing','maintaining'];
export const FOCI = ['direction','current_routine','minimum_action','cue_environment','attraction_reward','first_trial','feedback','recovery','review'];
export const METHODS = [
  {focus:'direction',goal:'找到用户认可的方向和在意的理由',needs:['reason','direction'],actions:['询问想改善的日常和原因','以用户自己的语言确认方向'],exit:'用户认可方向；不强迫抽象身份声明',source:'第1章28–32页；第2章41–45页'},
  {focus:'current_routine',goal:'理解一段真实日常和已有稳定行为',needs:['available_time','existing_cue','constraints'],actions:['了解上次尝试','区分事实和假设'],exit:'知道一个可用时机和主要限制',source:'第4章65–69页；第5章72–80页'},
  {focus:'minimum_action',goal:'选择真正可以结束的最小动作',needs:['minimum_action','completion_criteria'],actions:['缩小到容易启动的版本','明确完成即可停'],exit:'用户愿意重复且完成标准清晰',source:'第12章140–144页；第13章150–154页'},
  {focus:'cue_environment',goal:'连接具体提示并减少准备阻力',needs:['cue','location','frequency','environment'],actions:['连接已有稳定行为','提前摆好所需物品'],exit:'提示可以立即行动，环境安排已核实',source:'第5章72–80页；第6章86–91页'},
  {focus:'attraction_reward',goal:'分别设计行动前期待与完成后满足',needs:['attraction','reward'],actions:['了解真实偏好','选择符合长期方向的即时回报'],exit:'用户选定可接受的方式',source:'第8章104–109页；第15章173–175页'},
  {focus:'first_trial',goal:'获得一次真实尝试及体验',needs:['attempted','experience'],actions:['约定可行的首次尝试','询问最小反馈'],exit:'用户确实尝试；失败也能进入诊断',source:'第11章131–136页；第13章150–154页'},
  {focus:'feedback',goal:'按四大定律定位障碍并做一个小调整',needs:['experience','obstacle'],actions:['提示是否可见','是否有吸引力','是否足够容易','完成后有何感受'],exit:'有证据支持的下一项小调整或维持决定',source:'第3章50–60页；第16章179–184页'},
  {focus:'recovery',goal:'在下一次可行机会重新接上',needs:['next_opportunity','minimum_action'],actions:['允许回到最小版本','不补欠账或翻倍惩罚'],exit:'用户选择恢复动作；计划不等于已恢复行动',source:'第16章179–184页'},
  {focus:'review',goal:'检查行为是否继续服务方向',needs:['observations','user_decision'],actions:['选择维持、微调、暂停或结束','有需要时减少外部提醒'],exit:'用户决定下一阶段；没有固定天数毕业',source:'第19章205–208页；第20章213–221页'},
];

export function validateCoach(patch = {}) {
  if (patch.phase !== undefined && !PHASES.includes(patch.phase)) throw new Error('INVALID_PHASE');
  if (patch.current_focus !== undefined && !FOCI.includes(patch.current_focus)) throw new Error('INVALID_FOCUS');
  const allowed = new Set(['phase','current_focus','missing_information','pending_question','hypotheses','next_step','last_review']);
  for (const key of Object.keys(patch)) if (!allowed.has(key)) throw new Error(`INVALID_COACH_FIELD: ${key}`);
  return patch;
}
