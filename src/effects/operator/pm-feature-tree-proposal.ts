import { createHash } from 'node:crypto';
import { isRecord } from '../../core/evidence/is-record';
import { sha256Hex } from '../../core/evidence/sha256';
import { canonicalize } from '../../core/evidence/canonical-json';
import { FEATURE_TREE_PATH, parseFeatureTree, type FeatureTree, type Feature, type UserNeed } from '../../core/ci/feature-tree';
import { validateFeatureTreeTransition } from '../../core/ci/feature-tree-transition';
import { holdsSecret } from '../../core/security/secret-patterns';
import { isPrivateBoardText } from '../../core/security/public-board-text';
import type { GithubGet } from './github-read';
import type { GithubWrite } from './github-write';

const SHA = /^[0-9a-f]{40}$/u;
const MAX_SOURCE_BYTES = 1_048_576; // GitHub Contents API inline content.
const validSha = (value: unknown): value is string => typeof value === 'string' && SHA.test(value);
export class FeatureProposalRefusal extends Error {
  constructor(readonly code: string, readonly detail?: string) { super(code); }
}
const fail = (code: string, detail?: string): never => { throw new FeatureProposalRefusal(code, detail); };

export interface FeatureProposalPorts {
  readonly github: () => string | null;
  readonly repositoryId: string | undefined;
  readonly get: GithubGet;
  readonly write: GithubWrite;
  readonly ownerInstruction: () => string | null;
  readonly home: string;
}
interface Source {
  readonly repository: string;
  readonly branch: string;
  readonly commit: string;
  readonly tree: string;
  readonly blob: string;
  readonly text: string;
}
const blobOf = (bytes: Uint8Array): string => createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
const pathOf = (repo: string): string => `repos/${repo}`;
const refPath = (repo: string, ref: string): string => `${pathOf(repo)}/git/ref/heads/${encodeURIComponent(ref)}`;
const repoStill = (ports: FeatureProposalPorts, repo: string, signal: AbortSignal): void => {
  if (signal.aborted || ports.github() !== repo) fail('project_unverified');
};
async function getRef(ports: FeatureProposalPorts, repo: string, branch: string, signal: AbortSignal): Promise<string | null> {
  const reply = await ports.get([refPath(repo,branch),'--jq','{ref, sha: .object.sha}'],signal);
  if (reply === null) return null;
  if (!isRecord(reply) || reply.ref !== `refs/heads/${branch}` || !validSha(reply.sha)) fail('project_unverified');
  return (reply as {sha:string}).sha;
}
/** An empty matching-refs response proves absence; a failed read does not. */
async function proposalRef(ports:FeatureProposalPorts,repo:string,branch:string,signal:AbortSignal):Promise<string|null>{
  const raw=await ports.get([`${pathOf(repo)}/git/matching-refs/heads/${encodeURIComponent(branch)}`,'--jq','[.[] | {ref, sha: .object.sha}]'],signal);
  if(!Array.isArray(raw))return fail('reconcile_required','The proposal ref could not be read. Do not submit again.');
  const exact=raw.filter(row=>isRecord(row)&&row.ref===`refs/heads/${branch}`);
  if(exact.length===0)return null;
  if(exact.length!==1||!isRecord(exact[0])||!validSha(exact[0].sha))return fail('reconcile_required');
  return exact[0].sha;
}
/** Contents may dereference a symlink; the Git tree must name our exact regular file. */
async function regularBlob(ports:FeatureProposalPorts,repo:string,commit:string,signal:AbortSignal,knownTree?:string):Promise<string>{
  const info=knownTree===undefined?await ports.get([`${pathOf(repo)}/git/commits/${commit}`,'--jq','{sha, tree: .tree.sha}'],signal):{sha:commit,tree:knownTree};
  if(!isRecord(info)||info.sha!==commit||!validSha(info.tree))return fail('feature_tree_unavailable');
  const lookup=async(tree:string,path:string,type:string,mode:string)=>{
    const raw=await ports.get([`${pathOf(repo)}/git/trees/${tree}`,'--jq','{tree: [.tree[] | {path,type,mode,sha}], truncated}'],signal);
    if(!isRecord(raw)||raw.truncated!==false||!Array.isArray(raw.tree))return fail('feature_tree_unavailable');
    const rows=raw.tree.filter(entry=>isRecord(entry)&&entry.path===path);
    const entry=rows[0];
    if(rows.length!==1||!isRecord(entry)||entry.type!==type||entry.mode!==mode||!validSha(entry.sha))return fail('feature_tree_unavailable');
    return entry.sha;
  };
  const docs=await lookup(info.tree,'docs','tree','040000');
  return lookup(docs,'feature-tree.yaml','blob','100644');
}
async function readBlob(ports: FeatureProposalPorts, repo: string, commit: string, signal: AbortSignal, knownTree?:string): Promise<{blob:string;text:string}> {
  const expected = await regularBlob(ports,repo,commit,signal,knownTree);
  const raw = await ports.get([`${pathOf(repo)}/contents/${FEATURE_TREE_PATH}?ref=${commit}`,'--jq','{type, path, sha, encoding, content, size}'],signal);
  repoStill(ports,repo,signal);
  if (!isRecord(raw) || raw.type !== 'file' || raw.path !== FEATURE_TREE_PATH || raw.sha !== expected || !validSha(raw.sha)
    || raw.encoding !== 'base64' || typeof raw.content !== 'string' || typeof raw.size !== 'number'
    || !Number.isSafeInteger(raw.size) || raw.size < 0 || raw.size > MAX_SOURCE_BYTES) return fail('feature_tree_unavailable');
  const bytes = Buffer.from(raw.content.replace(/\s/gu,''),'base64');
  if (bytes.length !== raw.size || blobOf(bytes) !== raw.sha) return fail('feature_tree_unavailable');
  let text: string;
  try { text = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes); } catch { return fail('feature_tree_invalid'); }
  if (holdsSecret(text) || text.includes(ports.home)) return fail('private_text');
  return {blob:raw.sha,text};
}
async function currentBranch(ports: FeatureProposalPorts, signal: AbortSignal): Promise<{repo:string;branch:string;commit:string}> {
  const repo = ports.github();
  if (!repo || !ports.repositoryId) return fail('project_unverified');
  const metadata = await ports.get([pathOf(repo),'--jq','{id, full_name, default_branch}'], signal);
  if (!isRecord(metadata) || String(metadata.id) !== ports.repositoryId
    || typeof metadata.full_name !== 'string' || metadata.full_name.toLowerCase() !== repo.toLowerCase()
    || typeof metadata.default_branch !== 'string' || !metadata.default_branch || /[\x00-\x20]/u.test(metadata.default_branch)) return fail('project_unverified');
  const branch = metadata.default_branch;
  const commit = await getRef(ports,repo,branch,signal);
  if (commit === null) return fail('feature_tree_unavailable');
  repoStill(ports,repo,signal);
  return {repo,branch,commit};
}
async function currentSource(ports: FeatureProposalPorts, signal: AbortSignal): Promise<Source> {
  const {repo,branch,commit}=await currentBranch(ports,signal);
  const info = await ports.get([`${pathOf(repo)}/git/commits/${commit}`,'--jq','{sha, tree: .tree.sha}'],signal);
  if (!isRecord(info) || info.sha !== commit || !validSha(info.tree)) return fail('feature_tree_unavailable');
  const source = await readBlob(ports,repo,commit,signal,info.tree);
  repoStill(ports,repo,signal);
  return {repository:repo,branch,commit,tree:info.tree,...source};
}
export async function readFeatureProposalSource(ports: FeatureProposalPorts, signal: AbortSignal) {
  const source = await currentSource(ports,signal);
  parseFeatureTree(source.text);
  return {base_commit:source.commit,source_blob:source.blob,text:source.text};
}
const nodes = function*(tree: FeatureTree): Generator<Feature|UserNeed> {
  function* each(node:Feature|UserNeed):Generator<Feature|UserNeed>{yield node;for(const child of node.features)yield* each(child);}
  for(const need of tree.needs)yield* each(need);
};
async function historicalTrees(ports:FeatureProposalPorts, base:Source, previous:FeatureTree, candidate:FeatureTree, signal:AbortSignal) {
  const refs = new Set<string>();
  const prior = new Map([...nodes(previous)].map(node=>[node.id,node]));
  for (const node of nodes(candidate)) {
    const old=prior.get(node.id);
    node.replaces.filter(ref=>!old?.replaces.some(each=>each.id===ref.id&&each.at===ref.at)).forEach(ref=>refs.add(ref.at));
    if ('evidence' in node) node.evidence.filter(ref=>!old||!('evidence' in old)||!old.evidence.some(each=>canonicalize(each)===canonicalize(ref))).forEach(ref=>refs.add(ref.tree_commit));
  }
  refs.delete(base.commit);
  const history = new Map<string,FeatureTree>();
  for (const ref of refs) {
    if (!validSha(ref)) fail('feature_tree_history_unavailable');
    const relation=await ports.get([`${pathOf(base.repository)}/compare/${ref}...${base.commit}`,'--jq','{status, merge_base: .merge_base_commit.sha}'],signal);
    if (!isRecord(relation) || relation.merge_base !== ref || !['ahead','identical'].includes(String(relation.status))) fail('feature_tree_history_unavailable');
    const source=await readBlob(ports,base.repository,ref,signal);
    try {history.set(ref,parseFeatureTree(source.text));}catch{fail('feature_tree_history_unavailable');}
  }
  return history;
}
/** A commit and its regular file blob are immutable: repeat only the provider identity/ref check, not the whole tree read. */
async function sameBase(ports:FeatureProposalPorts, left:Source, signal:AbortSignal):Promise<boolean>{
  const right=await currentBranch(ports,signal);
  return left.repository===right.repo && left.branch===right.branch && left.commit===right.commit;
}
interface Proposal {
  readonly base_commit:string; readonly source_blob:string; readonly yaml:string; readonly mode:'structural'|'owner_direction';
  readonly why:string; readonly owner_instruction:string; readonly prune:readonly {id:string;reason:string}[];
}
/** A proposal is public as soon as the first Git object is written, not only when the PR merges. */
function privateProposalText(text:string,ports:FeatureProposalPorts):boolean {
  return isPrivateBoardText(text) || text.includes(ports.home);
}
function publicProposalBody(proposal:Proposal):string {
  // Separate the identifier from the reason without creating a credential-like key/value assignment.
  return `${proposal.why.trim()}\n\nBase: ${proposal.base_commit}\nMode: ${proposal.mode}\n${proposal.prune.map(ref=>`Prune ${ref.id} — ${ref.reason}`).join('\n')}\n\nProposal only. Owner direction, referenced evidence and actual acceptance remain reviewable; this does not merge or grant publication.`;
}
function decode(input:Readonly<Record<string,unknown>>,ports:FeatureProposalPorts):Proposal {
  if (Object.keys(input).sort().join()!=='base_commit,mode,owner_instruction,prune,source_blob,why,yaml'
    || !validSha(input.base_commit)||!validSha(input.source_blob)||(input.mode!=='structural'&&input.mode!=='owner_direction')
    ||typeof input.yaml!=='string'||!input.yaml.trim()||Buffer.byteLength(input.yaml)>MAX_SOURCE_BYTES
    ||typeof input.why!=='string'||!input.why.trim()||input.why.length>2000
    ||typeof input.owner_instruction!=='string'||!input.owner_instruction.trim()||input.owner_instruction!==ports.ownerInstruction()
    ||!Array.isArray(input.prune)) return fail('feature_proposal_not_authorized');
  if (privateProposalText(input.yaml,ports)||privateProposalText(input.why,ports)) return fail('private_text');
  const prune=input.prune.map(entry=>{
    if(!isRecord(entry)||Object.keys(entry).sort().join()!=='id,reason'||typeof entry.id!=='string'||typeof entry.reason!=='string'||!entry.reason.trim()) return fail('invalid_input');
    if(privateProposalText(entry.id,ports)||privateProposalText(entry.reason,ports)) return fail('private_text');
    return {id:entry.id,reason:entry.reason};
  });
  return {base_commit:input.base_commit,source_blob:input.source_blob,yaml:input.yaml,mode:input.mode,why:input.why,owner_instruction:input.owner_instruction,prune};
}
interface Receipt { readonly proposed:true;readonly changed:boolean;readonly pr_url:string;readonly branch:string;readonly commit:string;readonly base_commit:string }
async function existingProposal(ports:FeatureProposalPorts, repo:string, branch:string, baseBranch:string, base:string, blob:string, signal:AbortSignal):Promise<Receipt|null>{
  const head=await proposalRef(ports,repo,branch,signal);
  if(head===null)return null;
  const info=await ports.get([`${pathOf(repo)}/git/commits/${head}`,'--jq','{sha, parents: [.parents[].sha]}'],signal);
  const diff=await ports.get([`${pathOf(repo)}/compare/${base}...${head}`,'--jq','{status, files: [.files[].filename]}'],signal);
  const source=await readBlob(ports,repo,head,signal);
  if(!isRecord(info)||info.sha!==head||JSON.stringify(info.parents)!==JSON.stringify([base])||!isRecord(diff)||diff.status!=='ahead'
    ||JSON.stringify(diff.files)!==JSON.stringify([FEATURE_TREE_PATH])||source.blob!==blob) return fail('reconcile_required','The deterministic branch exists but differs from the proposal.');
  const list=await ports.get([`${pathOf(repo)}/pulls?state=all&head=${encodeURIComponent(repo.split('/')[0]+':'+branch)}&per_page=100`,'--jq','[.[] | {url: .html_url, head: .head.sha, head_ref: .head.ref, head_repo: .head.repo.full_name, base_ref: .base.ref, base_repo: .base.repo.full_name}]'],signal);
  if(!Array.isArray(list)||list.length!==1)return fail('reconcile_required','The exact proposal branch exists; the pull request outcome is not established. Do not submit again.');
  const pr=list[0];
  if(!isRecord(pr)||!validPr(pr.url,repo)||pr.head!==head||pr.head_ref!==branch||pr.base_ref!==baseBranch
    ||String(pr.head_repo).toLowerCase()!==repo.toLowerCase()||String(pr.base_repo).toLowerCase()!==repo.toLowerCase())return fail('reconcile_required');
  return {proposed:true,changed:false,pr_url:pr.url,branch,commit:head,base_commit:base};
}
const validPr=(value:unknown,repo:string):value is string=>typeof value==='string'&&value.toLowerCase().startsWith(`https://github.com/${repo.toLowerCase()}/pull/`)&&/^[1-9][0-9]*$/u.test(value.slice(`https://github.com/${repo}/pull/`.length));
export async function proposeFeatureTree(ports:FeatureProposalPorts,input:Readonly<Record<string,unknown>>,signal:AbortSignal):Promise<Receipt|{proposed:false;reason:'same'}>{
  const proposal=decode(input,ports), body=publicProposalBody(proposal);
  // Validate the final published representation as well as the input fields. The owner message is private and never published.
  if(privateProposalText(body,ports))return fail('private_text');
  const observed=await currentSource(ports,signal);
  const repo=observed.repository, targetBlob=blobOf(Buffer.from(proposal.yaml,'utf8'));
  const branch=`pm/feature-tree-${sha256Hex(canonicalize({repo,base:proposal.base_commit,blob:targetBlob,mode:proposal.mode,prune:proposal.prune})).slice(0,32)}`;
  // Reconcile an exact prior branch/PR first; never submit a second attempt for it.
  const existing=await existingProposal(ports,repo,branch,observed.branch,proposal.base_commit,targetBlob,signal);
  if(existing)return existing;
  if(observed.commit!==proposal.base_commit||observed.blob!==proposal.source_blob)return fail('feature_tree_changed','Read the exact current source and reconcile before proposing.');
  if(targetBlob===observed.blob)return {proposed:false,reason:'same'};
  let previous:FeatureTree,candidate:FeatureTree;
  try {previous=parseFeatureTree(observed.text);candidate=parseFeatureTree(proposal.yaml);}catch{return fail('feature_tree_invalid');}
  const history=await historicalTrees(ports,observed,previous,candidate,signal);
  try {validateFeatureTreeTransition(previous,candidate,{mode:proposal.mode,base_commit:observed.commit,history,prune:proposal.prune.map(ref=>({...ref,at:observed.commit}))});}
  catch(error){return fail('feature_tree_transition_invalid',error instanceof Error ? error.message : undefined);}
  if(!await sameBase(ports,observed,signal)||ports.ownerInstruction()!==proposal.owner_instruction)return fail('feature_tree_changed');
  const post=async(path:string,body:Readonly<Record<string,unknown>>,jq:string)=>{
    repoStill(ports,repo,signal);
    if(ports.ownerInstruction()!==proposal.owner_instruction)return fail('feature_proposal_not_authorized');
    const result=await ports.write('POST',`${pathOf(repo)}/${path}`,body,jq,signal);
    if(!isRecord(result))return fail('reconcile_required','A provider write outcome was not confirmed. Read the actual target; do not replay.');
    return result;
  };
  const tree=await post('git/trees',{base_tree:observed.tree,tree:[{path:FEATURE_TREE_PATH,mode:'100644',type:'blob',content:proposal.yaml}]},'{sha}');
  if(!validSha(tree.sha))return fail('reconcile_required');
  const commit=await post('git/commits',{message:'docs: propose feature tree update',tree:tree.sha,parents:[observed.commit]},'{sha}');
  if(!validSha(commit.sha))return fail('reconcile_required');
  // Confirm the exact intended content and single changed path before creating a reference.
  const diff=await ports.get([`${pathOf(repo)}/compare/${observed.commit}...${commit.sha}`,'--jq','{status, files: [.files[].filename]}'],signal);
  const content=await readBlob(ports,repo,commit.sha,signal);
  if(!isRecord(diff)||diff.status!=='ahead'||JSON.stringify(diff.files)!==JSON.stringify([FEATURE_TREE_PATH])||content.blob!==targetBlob)return fail('reconcile_required');
  if(!await sameBase(ports,observed,signal))return fail('feature_tree_changed','The default branch moved before proposal publication.');
  const pushed=await post('git/refs',{ref:`refs/heads/${branch}`,sha:commit.sha},'{ref, sha: .object.sha}');
  if(pushed.ref!==`refs/heads/${branch}`||pushed.sha!==commit.sha)return fail('reconcile_required');
  if(!await sameBase(ports,observed,signal))return fail('reconcile_required','The base moved after creating the proposal branch. No PR was submitted.');
  const pr=await post('pulls',{title:'docs: propose feature tree update',head:branch,base:observed.branch,draft:true,
    body},
    '{url: .html_url, head: .head.sha, base: .base.ref, draft}');
  if(!validPr(pr.url,repo)||pr.head!==commit.sha||pr.base!==observed.branch||pr.draft!==true)return fail('reconcile_required');
  const receipt=await existingProposal(ports,repo,branch,observed.branch,observed.commit,targetBlob,signal);
  if(!receipt||receipt.pr_url!==pr.url||receipt.commit!==commit.sha)return fail('reconcile_required');
  return {...receipt,changed:true};
}
