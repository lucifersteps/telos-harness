import test from 'node:test';
import assert from 'node:assert/strict';
import {monthlyGoal} from '../plugin/proactive-policies/goal-execution/monthly-goals.mjs';
import {createPolicySlot} from '../plugin/proactive-policy.mjs';

const list=(title,id='new',kind='reminder')=>({title,id,kind});
const dec='2026-12-01T00:00:00+08:00',jan='2027-01-01T00:00:00+08:00';
const event={id:'check',input_id:'msg',kind:'heartbeat'};
const read={action:'query',kind:'reminder',include_completed:true};
const selection=day_start=>({id:'goal_execution',enabled:true,context:{query_requirements:{
  day_start,day_end:day_start.replace('-01T','-02T'),goal_list_ids:[],action_list_ids:[]
}}});
const result=calendars=>({calendars,offset:0,total:0,items:[]});
const exec=(slot,args,response)=>slot.execute('personalPlan',args,{},async()=>response);
test('matches the local month, optional year, full-width digits, spaces and notes',()=>{
 for(const name of ['12月目标（示例）',' １２ 月 目标 ','2026年12月份目标清单','12月目标(无需勾选)']){
  assert.equal(monthlyGoal([list(name),list('2025年12月目标','past'),list('12月目标','calendar','event')],dec).id,'new');
 }
 for(const title of ['12月目标','11月目标','2026年1月目标','1月目标复盘','1月目标备份','周末1月目标','1月目标清单旧版']){
  assert.equal(monthlyGoal([list(title)],jan).state,'missing');
 }
 assert.equal(monthlyGoal([list('2027年01月目标')],jan).state,'matched');
});
test('new month, same-month replacement and resolved IDs never bleed across checks',async()=>{
 const slot=createPolicySlot();
 for(const [i,date,id] of [[1,dec,'dec'],[2,dec,'recreated'],[3,jan,'jan']]){
  const e={...event,id:String(i)},sel=selection(date);
  await slot.bind(e,sel);
  assert.equal(slot.view().context.monthly_goal,'pending');
  assert.deepEqual(slot.view().context.query_requirements.goal_list_ids,[]);
  await exec(slot,read,result([list('12月目标',date===dec?id:'dec'),list('1月目标','jan')]));
  assert.equal(slot.view().context.monthly_goal,'pending');
  await slot.bind(e,sel);
  assert.equal(slot.view().context.monthly_goal,'matched');
  assert.deepEqual(slot.view().context.query_requirements.goal_list_ids,[id]);
  assert.equal(slot.view().context.query_checks.goals,'read');
  assert.deepEqual(sel.context.query_requirements.goal_list_ids,[]);
 }
});
test('only complete unfiltered reads can select a source and full pagination remains required',async()=>{
 const slot=createPolicySlot(),sel=selection(dec),bind=()=>slot.bind(event,sel);
 const page={...result([list('12月目标')]),total:2,items:[{}]};
 await bind();
 await exec(slot,{...read,calendar_ids:['obsolete']},page);await bind();
 assert.equal(slot.view().context.monthly_goal,'pending');
 await exec(slot,read,page);await bind();
 assert.equal(slot.view().context.query_checks.goals,'needs_pagination');
 await exec(slot,{...read,offset:1},{...page,offset:1,calendars:[list('12月目标','replacement')]});await bind();
 assert.equal(slot.view().context.monthly_goal,'changed');
 assert.equal(slot.view().context.query_checks.goals,'unavailable');
 assert.deepEqual(slot.view().context.query_requirements.goal_list_ids,[]);
});
test('missing, ambiguous and broken reads allow unknown only, without blocking actions',async()=>{
 for(const [response,state] of [[result([list('11月目标')]),'missing'],[result([list('12月目标'),list('12月目标（无需勾选）','b')]),'ambiguous'],[{...result([list('12月目标')]),items_complete:false},'unavailable'],[{status:'failed'},'unavailable']]){
  const slot=createPolicySlot({now:()=>Date.parse(dec)+3600000}),sel=selection(dec);
  await slot.bind(event,sel);
  await exec(slot,read,response);
  await exec(slot,{action:'query',kind:'event',start:dec,end:sel.context.query_requirements.day_end},result([]));
  await slot.execute('activity_history',{start:dec,end:'2026-12-01T00:30:00+08:00'},{},async()=>({status:'ok'}));
  await slot.bind(event,sel);
  assert.equal(slot.view().context.monthly_goal,state);
  assert.equal(slot.view().context.query_checks.goals,'unavailable');
  if(response.items)assert.equal(slot.view().context.query_checks.actions,'read');
  assert.throws(()=>slot.beforeNotify({assessment:'on_track'}),/TELOS_EVIDENCE_UNKNOWN/);
  slot.beforeNotify({assessment:'unknown'});
 }
});

test('explicit fixed IDs remain authoritative even when unavailable',async()=>{
 const slot=createPolicySlot(),sel=selection(dec);
 sel.context.query_requirements.goal_list_ids=['fixed'];
 await slot.bind(event,sel);
 await exec(slot,read,result([list('12月目标')]));
 await slot.bind(event,sel);
 const c=slot.view().context;
 assert.equal(c.monthly_goal,undefined);
 assert.equal(c.query_checks.goals,'unavailable');
 assert.deepEqual(c.query_requirements.goal_list_ids,['fixed']);
});
