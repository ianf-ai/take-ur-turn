import { readFileSync } from 'node:fs';
import { machineFile } from '../../../src/hub/builtin-machine.js';
import { matchWorkflowRule } from '../../../src/hub/workflow-matcher.js';
import type { CompiledWorkflow, WorkflowDeclaration, ReviewNode } from '../../../src/protocol/workflow.js';
import type { ContextRecord } from '../../../src/protocol/types.js';
export const scenario=():WorkflowDeclaration=>JSON.parse(readFileSync(machineFile('workflow'),'utf8'));
export function custom(variant:'architect'|'independent'|'previous'|'same-role'='independent'):WorkflowDeclaration {
  const d=scenario();d.id='custom';d.flows=[d.flows[0]!];const f=d.flows[0]!;f.id='custom';
  const review=f.nodes.reviewing as ReviewNode;delete f.nodes.reviewing;
  f.nodes.first={...structuredClone(review),role:variant==='architect'?'architect':'reviewer',outcomes:{...review.outcomes,pass:'second',blocked_external:'second'}};
  f.nodes.second={...review,role:variant==='architect'||variant==='same-role'?'reviewer':'audit_b',after:['first'],review_of:variant==='previous'?'previous_review':'delivery',read_reviews:variant==='previous'?['first']:[]};
  for(const n of Object.values(f.nodes))if(n.kind==='work'&&n.next==='reviewing')n.next='first';
  if(variant!=='architect'&&variant!=='same-role')d.roles.push({id:'audit_b',name:'独立评审',skill:'jobs/audit-b.md',default_route:{agent:'codex',args:['-m','audit']}});
  return d;
}
export const record=(version:number,role:string,content_type:string,payload:Record<string,unknown>={}):ContextRecord=>({version,task_id:'test',timestamp:'',role,content_type,payload:{summary:'actual test input',body:'test evidence',...payload}});
type Warning={version:number;code:string};
export interface ReplayCursor {
  state:{status:string;waiting_for:string;needs_attention:boolean;warnings:Warning[]};
  prev:number;gate:Warning[];
}
/** Test-only injected interpreter, checked against the actual old derive on all histories. */
export function replay(m:CompiledWorkflow,flow:string,records:readonly ContextRecord[],cursor?:ReplayCursor):ReplayCursor {
  let status=cursor?.state.status??m.initial[flow]!,prev=cursor?.prev??0;
  let warnings=[...(cursor?.state.warnings??[])],gate=[...(cursor?.gate??[])];
  for(const r of [...records].sort((a,b)=>a.version-b.version)) {
    const rule=matchWorkflowRule(m.rules,status,r,flow)!;
    if(rule.retainWarnings==='none'){warnings=[];gate=[];}
    else if(rule.retainWarnings==='other'){warnings=warnings.filter(w=>!gate.includes(w));gate=[];}
    else if(rule.retainWarnings==='review-gate')warnings=warnings.filter(w=>gate.includes(w));
    if(r.version!==prev+1)warnings.push({version:r.version,code:r.version===prev?'VERSION_DUPLICATE':'VERSION_GAP'});
    prev=r.version;status=rule.to??status;
    if(rule.warning){const w={version:r.version,code:rule.warning};warnings.push(w);if(rule.reviewGate)gate.push(w);}
  }
  return {state:{status,waiting_for:warnings.length?'human':m.states[flow]![status]!.waiting_for,needs_attention:warnings.length>0,warnings},prev,gate};
}
interface ReviewObject {delivery:number|undefined;primary:number|undefined;read:number[]}
interface ReviewCursor {
  position:string;delivery:number|undefined;previous:number|undefined;
  chain:[string,number][];objects:Record<number,ReviewObject>;
}
/** Test-only relationship interpreter; resumable from any version boundary. */
export function reviewTrace(m:CompiledWorkflow,flow:string,records:ContextRecord[],cursor?:ReviewCursor):ReviewCursor {
  let p=cursor?.position??m.initial[flow]!,delivery=cursor?.delivery,previous=cursor?.previous;
  const chain=new Map<string,number>(cursor?.chain),objects={...cursor?.objects};
  for(const r of records) {
    const pos=m.catalog.positions.find(v=>v.flow===flow&&v.position===p)!;
    const n=pos.node;
    if(n.kind==='review'&&r.content_type==='review') {
      objects[r.version]={delivery,primary:n.review_of==='previous_review'?previous:delivery,read:(n.read_reviews??[]).flatMap(v=>chain.has(v)?[chain.get(v)!]:[])};
    }
    const rule=matchWorkflowRule(m.rules,p,r,flow)!;
    const effect=m.ruleEffects[rule.id]?.find(e=>e.flow===flow&&e.position===p);
    if(effect?.normal&&effect.delivery){delivery=r.version;chain.clear();previous=undefined;}
    if(n.kind==='review'&&r.content_type==='review'&&!rule.warning&&['pass','blocked_external'].includes(String(r.payload.verdict))){chain.set(p,r.version);previous=r.version;}
    else if(n.kind==='review'&&rule.to!==undefined&&rule.to!==p){delivery=undefined;previous=undefined;chain.clear();}
    p=rule.to??p;
  }
  return {position:p,delivery,previous,chain:[...chain],objects};
}
/** Static contract oracle. Does not implement production relation or read wiring. */
export function selectReviewObject(m:CompiledWorkflow,flow:string,records:ContextRecord[],at:number) {
  const object=reviewTrace(m,flow,records).objects[at];
  if(!object)throw Error('review version not found');
  return object;
}
