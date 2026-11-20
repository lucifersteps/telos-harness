import {readFileSync} from 'node:fs';
const method=readFileSync(new URL('../habit-coach/skills/habit-coach/SKILL.md',import.meta.url),'utf8');
export const id='habit_coach';
export const dependencies=['habit_context','habit_review','habit_tasks'];
export const instructions=`本轮只执行习惯回访。按当前 request.habit_id 读取认可的计划与反馈，再按需要只读查询 Streaks。询问本次尝试、阻碍或下一次最小动作，一次只关注一个问题。查询失败或记录缺失时保留未知，不能断言用户没有行动。不要套用目标执行诊断、要求查询工作日历或行为观察。不得打卡、记为错过、修改计划或另约回访；未来回访需要用户真实约定。必须调用 notify_user 一次，普通最终文本不会发给用户。`+"\n"+method;
export function create(){
  let context={};
  return {reset(){context={};},bind(event,value){context=value;},context(){return context;},
    execute(name,args,exec,run){return run();},beforeNotify(){},allowsRestrictedRead(){return false;}};
}
