import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Repository} from '../storage/repository.mjs';
import {HabitService} from '../core/service.mjs';
import {observeCreated} from '../core/native-completion.mjs';
const now=()=>new Date('2026-11-03T16:30:00Z'), timezone='Asia/Shanghai';
function fixture(t){
  const repository=new Repository({path:':memory:',now});t.after(()=>repository.close());repository.claimOwner('o');
  const target={name:'刚创建',task_id:randomUUID(),creation_key:randomUUID()},row={id:target.task_id,t:target.name,nt:[{st:'P',c:{b:'dsh-habit-coach:'+target.creation_key}}],n:false,st:'N',typ:0,fm:0,fdgd:0,fdow:127,ftpd:1,log:[],tz:timezone};
  const backup={version:2,app:'11.5.2.26183',tasks:[row]},sent=[];
  const management={config:{native_completion:{protocol:'streaks-completed-url-v1',day_start:'06:00',timezone,imported_target:target}},capabilities:()=>({inspect:true}),run:async()=>backup,runner:async(cmd,args)=>{sent.push(args.at(-1));row.log.push({t:1,d:20261103,ts:now().toISOString()});}};
  const owner=(id,kind='user')=>({owner_key:'o',session_id:'s',source_event_id:id,input_kind:kind});
  const service=new HabitService({repository,management,adapter:{capabilities:()=>({})},now});service.setup(owner('setup'),{name:'原有主习惯'});
  const run=(id,extra={},kind='user')=>service.streaks(owner(id,kind),{action:'complete_created',name:target.name,...extra});
  return {target,row,backup,management,sent,run,repository};
}
test('exact ID and creation receipt, no coaching plan or fixed shortcut, survives duplicate dispatches',async t=>{
  const f=fixture(t);const [a,b]=await Promise.all([f.run('a'),f.run('b')]);
  assert.equal(a.after.count,1);assert.equal(b.status,'already_complete');assert.deepEqual(f.sent,['streaks://x-callback-url/completed/'+f.target.task_id]);
  assert.equal(f.repository.current('o').name,'原有主习惯');
});
test('machine requests, wrong target, changed marker, and ambiguous history never dispatch',async t=>{
  const f=fixture(t);await assert.rejects(f.run('m',{},'machine'),/HUMAN/);await assert.rejects(f.run('wrong',{task_id:randomUUID()}),/NOT_IDENTIFIED/);
  f.row.log.push({t:3});await assert.rejects(f.run('unclear'),/UNKNOWN_NATIVE_HISTORY/);f.row.nt=[];
  assert.throws(()=>observeCreated(f.backup,f.target,'2026-11-03',timezone),/TARGET_CHANGED/);assert.equal(f.sent.length,0);
});
test('uncertain launch is never repeated on another user message, late evidence can resolve it',async t=>{
  const f=fixture(t);let calls=0;f.management.runner=async()=>{calls++;throw Error('lost response')};
  assert.equal((await f.run('one')).status,'unknown');assert.equal((await f.run('two')).status,'unconfirmed');
  f.row.log.push({d:20261103,t:1,ts:now().toISOString()});assert.equal((await f.run('three')).status,'already_complete');assert.equal(calls,1);
});

test('selected existing daily task uses its saved UUID without a creation marker',async t=>{
  const f=fixture(t);f.row.nt=[];
  delete f.management.config.native_completion.imported_target;
  const habit=f.repository.current('o');
  f.repository.setManagementBinding('o',habit.habit_id,{task_id:f.row.id,name:f.row.t,kind:'positive',target:1,schedule:{kind:'daily'}},{selected:true});
  assert.equal((await f.run('check')).after.count,1);
  assert.equal((await f.run('again')).status,'already_complete');assert.equal(f.sent.length,1);
});
test('an unknown task shortcut write cannot fall back to a second URL completion',async t=>{
  const f=fixture(t);
  f.repository.db.prepare('INSERT INTO streaks_actions VALUES(?,?,?,?,?,?,?,?,?)')
    .run('pending','o',f.target.task_id,'complete','2026-11-03','hash','unknown','[]','hash');
  await assert.rejects(f.run('fallback'),/PREVIOUS_STREAKS_WRITE_UNCONFIRMED/);
  assert.deepEqual(f.sent,[]);
});
