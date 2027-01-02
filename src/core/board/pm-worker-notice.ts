import { sha256Hex } from '../evidence/sha256';
import { SCOPE_CHANGE_HEADER, SCOPE_CHANGE_CONFIRMED_HEADER } from './pm-work-intent';

export const CONFIRMED_HEADER = SCOPE_CHANGE_CONFIRMED_HEADER;

/** What a worker gets in its logical mailbox. It carries no words of an issue, only where to read them. */
export const changeNotice = (issue: number, changed: number, url: string): string =>
  `The PM wrote on issue #${changed}: ${url} Read it before you go on. Then post a comment on issue #${issue} with these two lines:\n${CONFIRMED_HEADER}\nRe: ${url}\nReport the confirmation comment URL to the logical PM inbox with your seat brief's report command and a stable message ID. A mailbox acknowledgment is not confirmation of the scope change.`;

/** Plain issue comments that affect workers carry the same canonical target provenance as body edits. */
export function renderIssueNotice(words:string,affects:readonly number[]):string {
  return [SCOPE_CHANGE_HEADER,'Re: coordinator decision','Changed: additional instructions in the issue comment',
    'Why: coordinator clarification',`Affects: ${affects.map(number=>`#${number}`).join(', ')}`,'',words].join('\n');
}

export interface PmWorkerNotice {
  readonly target_issue:number;
  readonly changed_issue:number;
  readonly report_url:string;
  readonly lead_issue:number;
  readonly claim_urls:readonly string[];
}
export type PmWorkerNoticeReceipt =
  | {readonly status:'queued'|'acknowledged';readonly message_id:string;readonly report_url:string}
  | {readonly status:'pending'|'unknown';readonly reason:string};
export const workerNoticeMessagePrefix=(report:string,target:number)=>`pm-notice:${sha256Hex(JSON.stringify([report,target]))}:`;
export const workerNoticeMessageId=(report:string,target:number,assignment:string)=>`${workerNoticeMessagePrefix(report,target)}${sha256Hex(assignment).slice(0,32)}`;
