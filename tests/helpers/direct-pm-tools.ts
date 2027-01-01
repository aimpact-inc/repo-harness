import { randomUUID } from 'node:crypto';
import { pmChatTools, type PmChatToolContext } from '../../src/effects/operator/pm-chat-tools';
import { readPmToolEffects } from '../../src/effects/operator/pm-tool-audit';
import type { PmChatAction, PmChatChange, PmChatSource, PmChatTurnV1 } from '../../src/core/operator/pm-chat';

/** Direct shared tool fixture. No resident host, native session, persistence or scheduler emulation. */
export function directPmTools(base: Omit<PmChatToolContext,'seen'|'saw'|'source'|'changed'|'acted'|'attempt_id'|'settle'|'effect_unknown'|'effect_audited'|'turns'>,
  boardText: string, source: PmChatSource, history: readonly PmChatTurnV1[] = []) {
  const attempt = randomUUID();
  let seen = boardText;
  let effectUnknown = false;
  const changes: PmChatChange[] = [];
  const actions: PmChatAction[] = [];
  const tools = pmChatTools({ ...base, seen:()=>seen, saw:text=>{seen=text;}, source:()=>source,
    changed:change=>changes.push(change), acted:action=>actions.push(action), attempt_id:()=>attempt,
    settle:run=>run(new AbortController().signal), effect_unknown:id=>{if(id===attempt)effectUnknown=true;}, effect_audited:()=>{},
    turns:()=>history,
  });
  const call = async (name: string, input: Record<string, unknown> = {}) => {
    const tool = tools.find(candidate=>candidate.name===name);
    if (!tool) return {text:'Unknown tool',isError:true};
    const result = await tool.handler(input,{signal:new AbortController().signal});
    return typeof result==='string' ? {text:result,isError:false} : {text:result.content.find(each=>each.type==='text')?.text ?? '',isError:result.isError===true};
  };
  return {attempt,changes,actions,tools,call,get unknown(){return effectUnknown || readPmToolEffects(base.repository_id,attempt,base.env ?? process.env).kind==='unknown';}};
}
