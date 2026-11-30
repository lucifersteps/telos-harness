import test from 'node:test';
import assert from 'node:assert/strict';
import {Session} from '@deepseek-ai/dsh-session';
import {createUserMessage} from '@deepseek-ai/dsh-llm';
import {mountStopReview,STOP_REVIEW} from '../plugin/stop-review.mjs';
import {ContextRetention} from '../plugin/context-retention.mjs';
import {conversationTurns} from '../plugin/schedule.mjs';

function setup(kind='user') {
  const session=Session.create('stop-review-test'),inbox={nextStep:[]};
  let stop;
  mountStopReview({effect(){}},{session,inbox,ctx:{on(name,fn){stop=fn;return ()=>{};}},
    inject(message){inbox.nextStep.push(message);}});
  session.append('turn/start',{turn:1});
  const input=id=>session.append('user/message',createUserMessage({id,source:{kind},content:[{type:'text',text:id}]}),{surfaceOp:'append'});
  const first=input('first');
  const final=(reason='stop')=>session.append('assistant/message',{turn:1,step:1,
    message:{role:'assistant',content:[{type:'text',text:'candidate'}]},stream:[{chunk:{type:'finish',reason:{kind:reason}}}]},{surfaceOp:'append'});
  final();
  const check=(aborted=false)=>stop({turn:1,signal:{aborted}});
  const admit=()=>session.append('user/message',inbox.nextStep.shift(),{surfaceOp:'append'});
  return {session,inbox,input,first,final,check,admit};
}

test('background, interrupted generation and queued human input do not trigger review',()=>{
  const timer=setup('schedule');timer.check();assert.equal(timer.inbox.nextStep.length,0);
  const h=setup();h.check(true);assert.equal(h.inbox.nextStep.length,0);
  h.final('length');h.check();assert.equal(h.inbox.nextStep.length,0);
  h.final();h.inbox.nextStep.push({id:'incoming'});h.check();assert.deepEqual(h.inbox.nextStep,[{id:'incoming'}]);
});

test('repair cannot repeat review, but a new human steer in the same turn can',()=>{
  const h=setup();h.check();h.check();assert.equal(h.inbox.nextStep.length,1);
  h.admit();h.final();h.check();assert.equal(h.inbox.nextStep.length,0);
  const second=h.input('second');h.final();h.check();assert.equal(h.inbox.nextStep.length,1);
  assert.equal(h.inbox.nextStep[0].source.inputId,second.data.id);
});

test('only final reviewed text is delivered; failed or cancelled review clears partial text',()=>{
  for(const reason of ['completed','error','cancelled']) {
    const h=setup();h.check();h.admit();h.final();
    h.session.append('turn/end',{turn:1,reason:{kind:reason}});
    const [turn]=conversationTurns(h.session.snapshotEvents());
    assert.deepEqual(turn.users,[h.first.data.id]);
    assert.equal(turn.text,reason==='completed'?'candidate':'');
  }
});

test('review and superseded draft retire only after completed turn is acknowledged',()=>{
  const h=setup();const candidate=h.session.snapshotEvents().at(-1);
  h.check();const review=h.admit();const corrected=h.final();
  const retention=new ContextRetention(h.session);retention.apply({eligible:[1]});
  assert.ok(h.session.surface.nodes.includes(review.seq));
  h.session.append('turn/end',{turn:1,reason:{kind:'completed'}});
  retention.apply();assert.ok(h.session.surface.nodes.includes(review.seq));
  retention.apply({eligible:[1]});
  assert.ok(!h.session.surface.nodes.includes(review.seq));
  assert.ok(!h.session.surface.nodes.includes(candidate.seq));
  assert.ok(h.session.surface.nodes.includes(corrected.seq));
  assert.equal(h.session.eventAt(review.seq).data.source.kind,STOP_REVIEW);
});

test('verification rejected before pre-step admission still withholds the old draft',()=>{
  const h=setup();h.check();
  h.session.append('agent/inbox/spliced',{target:'next-step',start:0,removed:[],inserted:h.inbox.nextStep});
  h.session.append('turn/end',{turn:1,reason:{kind:'error'}});
  assert.equal(conversationTurns(h.session.snapshotEvents())[0].text,'');
});
