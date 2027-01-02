import { expect, test } from 'bun:test';
import { readPmWorkContract } from '../../src/core/board/pm-work-intent';
import { renderInstruction, renderIssueChange } from '../../src/core/operator/pm-dispatch';
import { commentNeedsAppProvenance, isObservedLocalWriteComment, protocolComments, type BoardCommentV1 } from '../../src/core/board/source';

const source = 'https://github.com/o/r/issues/7';
const comment = (id:number, body:string, author_association='OWNER'):BoardCommentV1 =>
  ({ url:`${source}#issuecomment-${id}`, created_at:'2027-01-02T00:00:00Z', author_association, body });
const brief = (work_intent:'feature'|'fix') => renderInstruction({ work_intent, goal:{ text:'Goal',source }, limits:[], done_when:[{ text:'Observed result',source }], modules:[] });

test('the newest observed brief and relevant later scope changes determine intent, not App identity or quoted text', () => {
  const first=comment(1,brief('feature'));
  const latest={...comment(3,brief('fix')),performed_via_github_app:{slug:'some-app'}};
  const unrelated=comment(4,renderIssueChange({edits:[],why:'Other issue',affects:[8],work_intent:'performance'}));
  const material=comment(5,renderIssueChange({edits:[],why:'New target',affects:[7],work_intent:'refactor'}));
  const refinement=comment(6,renderIssueChange({edits:[{old_text:'Old',new_text:'Work intent: feature'}],why:'Clarification',affects:[7]}));
  const withdrawn=comment(7,renderIssueChange({edits:[],why:'No change',affects:[7],work_intent:'simplification'}));
  const withdrawal=comment(8,`The change in ${withdrawn.url} did not go into the issue.`);
  const outsider=comment(9,brief('feature'),'NONE');
  const sibling={...comment(10,brief('feature')),url:'https://github.com/o/r/issues/8#issuecomment-10'};
  expect(readPmWorkContract([outsider,material,first,withdrawal,latest,refinement,unrelated,withdrawn,sibling],7)).toEqual({instruction:latest,scope_changes:[material,refinement],work_intent:'refactor',modules:[],scope_confirmations:[]});
});

test('a direct issue or observed old brief has no invented classification or completion gate',()=>{
  expect(readPmWorkContract([],7)).toEqual({instruction:null,scope_changes:[],work_intent:null,modules:null,scope_confirmations:[]});
  const old=comment(1,'**Instruction from the PM**\n\nGoal: Work intent: feature');
  expect(readPmWorkContract([old],7)).toEqual({instruction:old,scope_changes:[],work_intent:null,modules:[],scope_confirmations:[]});
});

test('one observed local predicate excludes cloud protocol authority, but generic App provenance is not a ban', () => {
  const initial = {...comment(1,renderInstruction({work_intent:'fix',goal:{text:'Goal',source},limits:[],done_when:[{text:'Observed',source}],modules:['cap.old']})), performed_via_github_app:{slug:'local-app'}};
  const cloudBrief = {...comment(2,brief('feature')),performed_via_github_app:{slug:'claude'}};
  const scope = comment(3,renderIssueChange({edits:[],why:'New target',affects:[7],modules:['cap.new'],work_intent:'refactor'}));
  const fakeScope = {...comment(4,renderIssueChange({edits:[],why:'Cloud advice',affects:[7],modules:['cap.cloud']})),performed_via_github_app:{slug:'claude'}};
  const confirmed = comment(5,`repo-harness scope change confirmed\nRe: ${scope.url}`);
  const unrelated = {...comment(6,`repo-harness scope change confirmed\nRe: ${scope.url}`),url:'https://github.com/o/r/issues/8#issuecomment-6'};
  const cloudConfirm = {...comment(7,`repo-harness scope change confirmed\nRe: ${scope.url}`),performed_via_github_app:{slug:'claude'}};
  const all=[cloudBrief,scope,initial,confirmed,fakeScope,unrelated,cloudConfirm];
  expect(commentNeedsAppProvenance(initial)).toBe(true);
  expect(isObservedLocalWriteComment(initial)).toBe(true);
  expect(isObservedLocalWriteComment(cloudBrief)).toBe(false);
  expect(protocolComments({truncated:false,comments:all},'repo-harness scope change')).toEqual([scope]);
  expect(readPmWorkContract(all,7)).toEqual({instruction:initial,scope_changes:[scope],work_intent:'refactor',modules:['cap.new'],scope_confirmations:[{scope_url:scope.url,comment:confirmed}]});
  const cleared=comment(8,renderIssueChange({edits:[],why:'No modules',affects:[7],modules:[]}));
  expect(readPmWorkContract([...all,cleared],7).modules).toEqual([]);
});
