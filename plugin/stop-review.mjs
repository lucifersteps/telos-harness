// One verification step per human input, inside the host's existing turn.
import {createUserMessage} from '@deepseek-ai/dsh-llm';

export const STOP_REVIEW='telos-stop-review';
export const isStopReview=message=>message.source?.kind===STOP_REVIEW;
const textOf=message=>(message?.content??[]).filter(b=>b.type==='text').map(b=>b.text).join('\n');

export function mountStopReview(scope,agent) {
  // The native log already owns input identity, calls, results and review markers.
  // Reconstruct only the open turn; no parallel task ledger or persistent flags.
  const dispose=agent.ctx.on('agent/turn-stopping',({turn,signal})=>{
    if(signal.aborted||agent.inbox.nextStep.length)return;
    const events=agent.session.snapshotEvents();
    const start=events.findLastIndex(e=>e.type==='turn/start'&&e.data.turn===turn);
    if(start<0)return;
    const current=events.slice(start+1);
    const input=current.findLast(e=>e.type==='user/message'&&e.data.source?.kind==='user')?.data;
    if(!input||current.some(e=>e.type==='user/message'&&isStopReview(e.data)&&e.data.source.inputId===input.id))return;
    const final=current.findLast(e=>e.type==='assistant/message');
    if(!final||final.data.interrupted||!textOf(final.data.message).trim())return;
    const finish=final.data.stream?.findLast(e=>e.chunk?.type==='finish')?.chunk.reason?.kind;
    if(finish&&finish!=='stop')return;
    if(final.data.message.content.some(b=>b.type==='tool-call'))return;
    // pre-step already refreshed this authoritative snapshot before the final
    // model call. The continuation refreshes it again through the same path.
    const state=events.findLast(e=>e.type==='user/message'&&e.data.source?.kind==='telos-current-state')
      ?.data.source.state.current['telos:business']??null;
    const calls=current.filter(e=>e.type==='tool/call').map(e=>{
      const result=current.findLast(r=>r.type==='tool/result'
        &&(r.data.message?.toolCallId??r.data.message?.source?.callId)===e.data.callId)?.data.message;
      return {id:e.data.callId,name:e.data.name,result_received:!!result,...(result?{is_error:!!result.isError}:{})};
    });
    agent.inject(createUserMessage({source:{kind:STOP_REVIEW,inputId:input.id},content:[{type:'text',text:
      '[TELOS STOP REVIEW]\n上一条候选回复尚未发送。这是内部核验，不是用户新请求或批准。\n'+
      '请结合用户请求、当前轮全部实际工具调用及其返回值、当前业务状态，核对候选回复。调用目录只表示调用及返回是否存在，不表示业务成功；具体操作和批量每项结果以已有工具返回为准。\n'+
      '创建、修改、保存成功和等待确认的声明必须有对应记录。没有调用不能视为已执行；查询不等于写入，收到结果不等于保存成功。也要识别只作承诺而遗漏实际执行的请求。\n'+
      '如有遗漏，继续调用必要工具；已成功的操作不要重复执行。结果未知时先核实，不盲目重试。沿用当前直接写入和审批策略，不额外索要确认，不自行编造确认卡片。\n'+
      '普通聊天、必要澄清或真实等待确认可以结束。不要输出核验过程或“核验通过”；请输出最终给用户的回复。此请求仅核验一次，纠偏后不再重复核验。\n'+
      JSON.stringify({tool_calls:calls,business_state:state})}]}));
  });
  scope.effect(()=>dispose);
}
