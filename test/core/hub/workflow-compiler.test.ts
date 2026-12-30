import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { machineFile } from '../../../src/hub/builtin-machine.js';
import { compile, verifyCompiledWorkflow } from '../../../src/hub/workflow-compiler.js';
import { matchWorkflowRule } from '../../../src/hub/workflow-matcher.js';
import { FOLD_RULES, INITIAL_STATUS, WAITING_FOR_BASE, matchFoldRuleIn } from '../../../src/hub/fold-rules.js';
import { derive } from '../../../src/hub/state-machine.js';
import { workflowDeclarationSchema } from '../../../src/protocol/workflow-schema.js';
import type { CompiledWorkflow, LegacyWorkflowBaseline, WorkflowDeclaration, WorkflowNode } from '../../../src/protocol/workflow.js';
import type { ContextRecord, Flow } from '../../../src/protocol/types.js';
import { scenario, custom, replay, record, selectReviewObject, reviewTrace } from './workflow-fixtures.js';

const legacy=JSON.parse(readFileSync(machineFile('legacy'),'utf8')) as LegacyWorkflowBaseline;
const current=compile(scenario());
function differences(a:unknown,b:unknown,p=''):string[] {
  if(a===b)return [];
  if(a&&b&&typeof a==='object'&&typeof b==='object')return [...new Set([...Object.keys(a),...Object.keys(b)])].flatMap(k=>differences((a as Record<string,unknown>)[k],(b as Record<string,unknown>)[k],`${p}/${k}`));
  return [p];
}
describe('workflow protocol 1 compiler',()=>{
  it('preserves the complete old 23 rows; new defaults differ only at /18/to',()=>{
    expect(legacy.rules).toEqual(FOLD_RULES);expect(current.rules).toHaveLength(23);
    expect(differences(legacy.rules,current.rules)).toEqual(['/18/to']);
    expect(current.rules[18]).toEqual({...FOLD_RULES[18],to:'closed'});
    expect(current.initial).toEqual(INITIAL_STATUS);expect(legacy.initial).toEqual(INITIAL_STATUS);
    for(const f of Object.keys(current.states)) {
      expect(current.states[f]).not.toHaveProperty('approved');
      expect(legacy.states[f]!.approved).toEqual({kind:'accepted',waiting_for:'human',terminal:true,absorbing:false,human_gate:false});
      for(const [p,props] of Object.entries(current.states[f]!)) {
        expect(legacy.states[f]![p]).toEqual(props);
        expect(props.waiting_for).toBe(WAITING_FOR_BASE[p as keyof typeof WAITING_FOR_BASE]);
      }
    }
  });
  it('compares both products over exactly 105,840 matcher classes including unreachable historical states',()=>{
    let count=0;
    for(const flow of Object.keys(INITIAL_STATUS))for(const status of Object.keys(WAITING_FOR_BASE))
      for(const role of ['architect','executor','reviewer','human','other'])
        for(const type of ['note','decision','design','code_changes','revision','review','unknown',undefined,null])
          for(const ack of [true,false,'true'])for(const verdict of ['pass','blocked_external','fail_code','fail_design',undefined,null,'unknown'])
            for(const decision of ['approve','reject','close','unknown']) {
              const r={role,content_type:type,payload:{ack,verdict,decision}};
              const old=matchFoldRuleIn(FOLD_RULES,status,r,flow)!;
              assert.deepEqual(matchWorkflowRule(legacy.rules,status,r,flow),old);
              const expected=old.id==='approve'?{...old,to:'closed'}:old;
              assert.deepEqual(matchWorkflowRule(current.rules,status,r,flow),expected);count++;
            }
    expect(count).toBe(105840);
  });
  it('cold/hot replays every existing history fixture against production derivation',()=>{
    const fixtures=JSON.parse(readFileSync(new URL('../../fixtures/sequences.json',import.meta.url),'utf8')) as {task_id?:string;flow?:Flow;records:ContextRecord[]}[];
    let splits=0;
    for(const f of fixtures) {
      if(!f.task_id||f.task_id==='project')continue;
      const flow=f.flow??'full',records=[...f.records].sort((a,b)=>a.version-b.version);
      const expected=derive(f.task_id,records,flow);
      const actual=replay(legacy,flow,records);
      expect(actual.state).toEqual(expected);
      for(let i=0;i<=records.length;i++) {
        expect(replay(legacy,flow,records.slice(i),replay(legacy,flow,records.slice(0,i))).state).toEqual(expected);splits++;
        expect(replay(current,flow,records.slice(i),replay(current,flow,records.slice(0,i))).state).toEqual(replay(current,flow,records).state);
      }
    }
    expect(splits).toBeGreaterThan(100);
  });
  it('keeps ordinary warnings at approve, clears gate warnings, absorbs later records, and diagnoses current close gaps',()=>{
    for(const flow of Object.keys(current.initial)) {
      const seq=[record(1,'other','unknown'),record(2,'reviewer','review',{verdict:'pass'}),record(3,'human','decision',{decision:'approve'})];
      const result=replay(current,flow,seq);
      expect(result.state.status).toBe('closed');expect(result.state.waiting_for).toBe('human');
      expect(result.state.warnings).toEqual([{version:1,code:'OUT_OF_TABLE'}]);
      const late=replay(current,flow,[record(4,'reviewer','review',{verdict:'pass'})],result);
      expect(late.state.status).toBe('closed');expect(late.state.warnings.at(-1)?.code).toBe('CLOSED_ABSORB');
      const close=replay(current,flow,[record(7,'human','decision',{decision:'close'})],late);
      expect(close.state.warnings).toEqual([{version:7,code:'VERSION_GAP'}]);
      const old=replay(legacy,flow,seq);expect(old.state.status).toBe('approved');
      expect(replay(legacy,flow,[record(4,'reviewer','review',{verdict:'pass'})],old).state.status).toBe('pending_approval');
      expect(replay(current,flow,[record(1,'human','decision',{decision:'approve'})]).state.status).toBe(current.initial[flow]);
      for(const p of Object.keys(current.states[flow]!)) {
        const r=matchWorkflowRule(current.rules,p,record(1,'human','decision',{decision:'close'}),flow)!;
        expect(r.to).toBe('closed');
      }
    }
  });
  it('expands review defaults, preserves array order, is deterministic under object-key permutations and never mutates input',()=>{
    const input=scenario();for(const f of input.flows)for(const n of Object.values(f.nodes))if(n.kind==='review'){delete n.review_of;delete n.read_reviews;}
    const before=structuredClone(input),a=compile(input);
    const reverse=(v:unknown):unknown=>Array.isArray(v)?v.map(reverse):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).reverse().map(([k,v])=>[k,reverse(v)])):v;
    expect(compile(reverse(input))).toEqual(a);expect(input).toEqual(before);
    for(const pos of a.catalog.positions)if(pos.node.kind==='review')expect(pos.node).toMatchObject({review_of:'delivery',read_reviews:[]});
    expect(compile(scenario())).toEqual(a);
  });
  it('detects shadowing and corrupt destinations in the compiled finite-envelope audit',()=>{
    const broken=structuredClone(current);(broken.rules as unknown[]).unshift({id:'shadow',authors:[],when:{},to:'closed'});
    expect(()=>verifyCompiledWorkflow(broken)).toThrow(/first-match/);
    const dest=structuredClone(current);(dest.rules[18] as {to:string}).to='missing';
    expect(()=>verifyCompiledWorkflow(dest)).toThrow(/absent state/);
  });
  it.each(['architect','independent','previous','same-role'] as const)('compiles and traces a real two-review chain (%s)',variant=>{
    const d=custom(variant),machine=compile(d),f=d.flows[0]!;
    const first=f.nodes.first!,second=f.nodes.second!;
    assert(first.kind==='review'&&second.kind==='review');
    const seq=[record(1,'architect','design'),record(2,'executor','code_changes'),record(3,'human','note',{ack:true}),
      record(4,first.role,'review',{verdict:'pass',ref_version:2}),record(5,'human','note'),
      record(6,second.role,'review',{verdict:'fail_code',ref_version:variant==='previous'?4:2}),record(7,'executor','revision',{ref_version:6}),
      record(8,first.role,'review',{verdict:'pass',ref_version:7}),record(9,second.role,'review',{verdict:'pass',ref_version:variant==='previous'?8:7}),record(10,'human','decision',{decision:'approve'})];
    // A small test interpreter consumes the compiler's position facts; runtime relations handle wiring.
    expect(selectReviewObject(machine,f.id,seq,4)).toEqual({delivery:2,primary:2,read:[]});
    expect(selectReviewObject(machine,f.id,seq,6)).toEqual({delivery:2,primary:variant==='previous'?4:2,read:variant==='previous'?[4]:[]});
    expect(selectReviewObject(machine,f.id,seq,9)).toEqual({delivery:7,primary:variant==='previous'?8:7,read:variant==='previous'?[8]:[]});
    for(let i=0;i<=seq.length;i++) {
      expect(replay(machine,f.id,seq.slice(i),replay(machine,f.id,seq.slice(0,i))).state).toEqual(replay(machine,f.id,seq).state);
      expect(reviewTrace(machine,f.id,seq.slice(i),reviewTrace(machine,f.id,seq.slice(0,i)))).toEqual(reviewTrace(machine,f.id,seq));
    }
    expect(replay(machine,f.id,seq).state.status).toBe('closed');
    const forms=machine.catalog.forms.filter(form=>form.phase==='evaluation');
    expect(forms).toHaveLength(2);expect(new Set(forms.map(form=>form.id)).size).toBe(2);
    expect(machine.catalog.actions.filter(a=>a.position==='second'&&a.outcome==='fail_design')[0]?.route).toBe('normal');
    expect(machine.catalog.positions.find(p=>p.position==='second')?.delivery_sources).toEqual(['implementing','revising']);
  });
  it('accepts arbitrary state/flow names, renamed roles and a separate skill/route; keeps same-name nodes in flows isolated',()=>{
    const d=custom('independent');
    d.roles.forEach((r,i)=>{const old=r.id;r.id=`worker_${i}`;r.skill=`jobs/${r.id}.md`;r.default_route={agent:'runner',args:['--role',r.id]};for(const f of d.flows)for(const n of Object.values(f.nodes)){
      if((n.kind==='work'||n.kind==='review')&&n.role===old)n.role=r.id;
      if(n.kind==='review'&&n.withdraw?.role===old)n.withdraw.role=r.id;
    }});
    const f=d.flows[0]!,map=Object.fromEntries(Object.keys(f.nodes).map((p,i)=>[p,`Position ${i}/x~` ]));
    const rename=(p:string)=>map[p]!;
    f.id='custom/flow';f.start=rename(f.start);f.exception_gate=rename(f.exception_gate);
    for(const n of Object.values(f.nodes)) {
      if(n.kind==='work')n.next=rename(n.next);
      else if(n.kind==='review') {
        n.after=n.after.map(rename);n.read_reviews=n.read_reviews?.map(rename)??[];
        for(const v of Object.keys(n.outcomes) as (keyof typeof n.outcomes)[]) {const to=n.outcomes[v];n.outcomes[v]=typeof to==='string'?rename(to):{human:rename(to.human)};}
        if(n.withdraw)n.withdraw.to=rename(n.withdraw.to);
      } else if(n.kind==='gate'){n.approve=rename(n.approve);n.reject=rename(n.reject);}
    }
    f.nodes=Object.fromEntries(Object.entries(f.nodes).map(([p,n])=>[rename(p),n]));
    const other=structuredClone(f);other.id='another';
    for(const n of Object.values(other.nodes))if(n.kind==='review')n.role=d.roles[0]!.id;
    d.flows.push(other);
    const m=compile(d);expect(m.initial[f.id]).toBe(f.start);expect(m.states[f.id]![rename('closed')]!.absorbing).toBe(true);
    expect(m.catalog.roles).toHaveLength(5);
    const finalReview=rename('second');
    expect(m.catalog.actions.find(a=>a.flow===f.id&&a.position===finalReview)?.role).not.toBe(m.catalog.actions.find(a=>a.flow===other.id&&a.position===finalReview)?.role);
    for(const flow of d.flows) {
      const first=flow.nodes[rename('first')],second=flow.nodes[rename('second')];
      assert(first?.kind==='review'&&second?.kind==='review');
      const seq=[record(1,d.roles[0]!.id,'design'),record(2,d.roles[1]!.id,'code_changes'),record(3,first.role,'review',{verdict:'pass',ref_version:2}),record(4,second.role,'review',{verdict:'pass',ref_version:2}),record(5,'human','decision',{decision:'approve'})];
      expect(selectReviewObject(m,flow.id,seq,4)).toEqual({delivery:2,primary:2,read:[]});
      expect(replay(m,flow.id,seq).state.status).toBe(rename('closed'));
      for(let i=0;i<=seq.length;i++) {
        expect(reviewTrace(m,flow.id,seq.slice(i),reviewTrace(m,flow.id,seq.slice(0,i)))).toEqual(reviewTrace(m,flow.id,seq));
        expect(replay(m,flow.id,seq.slice(i),replay(m,flow.id,seq.slice(0,i))).state).toEqual(replay(m,flow.id,seq).state);
      }
    }
  });
  it('derives counting, expected-revision loops and dormant effects from structure',()=>{
    expect(current.ruleEffects['design-implement']?.every(e=>!e.counts_round)).toBe(true);
    expect(current.ruleEffects['design-review']?.every(e=>e.counts_round)).toBe(true);
    expect(current.ruleEffects['code-review']?.every(e=>e.counts_round)).toBe(true);
    expect(current.ruleEffects['ordinary-note']?.find(e=>e.position==='pending_approval')?.enters_gate).toBe(false);
    expect(current.ruleEffects['review-fail-design']?.find(e=>e.flow==='full')?.expected_revision).toEqual(['implementing']);
    expect(current.ruleEffects['review-fail-design']?.find(e=>e.flow==='design')?.expected_revision).toBeUndefined();
    expect(current.ruleEffects['executor-note-reclaim']?.find(e=>e.flow==='solo')).toMatchObject({dormant:true,normal:false});
    expect(current.catalog.positions.some(p=>p.flow==='solo'&&p.position==='reviewing')).toBe(false);
    expect(compile(custom('architect')).catalog.actions.find(a=>a.position==='first'&&a.outcome==='pass')?.role).toBe('architect');
    const multiple=compile(custom('architect'));
    expect(Object.values(multiple.ruleEffects).flat().find(e=>e.position==='second'&&e.expected_revision)?.expected_revision).toEqual(['implementing']);
  });
  it('property: serial work/review graphs of varying lengths retain every action after renaming and key permutation',()=>{
    for(let length=1;length<=6;length++) {
      const nodes:Record<string,WorkflowNode>={};
      const roles=Array.from({length},(_,i)=>({id:`worker_${i}`,name:`Worker ${i}`,skill:`jobs/${i}.md`,default_route:'pi'}));
      for(let i=0;i<length;i++)nodes[`work-${i}`]={kind:'work',role:roles[i]!.id,deliver:['code_changes','revision'],next:i+1===length?'first':`work-${i+1}`};
      nodes.first={kind:'review',role:roles[0]!.id,after:[`work-${length-1}`],outcomes:{pass:'second',blocked_external:'second',fail_code:'work-0',fail_design:{human:'accept'}}};
      nodes.second={kind:'review',role:roles[0]!.id,after:['first'],review_of:'previous_review',read_reviews:['first'],outcomes:{pass:'accept',blocked_external:'accept',fail_code:'work-0',fail_design:{human:'accept'}}};
      nodes.accept={kind:'gate',approve:'approved',reject:'work-0'};nodes.approved={kind:'closed'};
      const d:WorkflowDeclaration={protocol_version:1,id:'serial',roles,flows:[{id:'custom',start:'work-0',exception_gate:'accept',nodes}]};
      const a=compile(d);d.flows[0]!.nodes=Object.fromEntries(Object.entries(nodes).reverse());expect(compile(d)).toEqual(a);
      const records=roles.map((r,i)=>record(i+1,r.id,'code_changes'));
      records.push(record(length+1,roles[0]!.id,'review',{verdict:'pass'}),record(length+2,roles[0]!.id,'review',{verdict:'pass'}),record(length+3,'human','decision',{decision:'approve'}));
      expect(replay(a,'custom',records).state.status).toBe('approved');
      expect(a.states.custom!.approved).toMatchObject({kind:'closed',terminal:true,absorbing:true});
      expect(replay(a,'custom',[record(length+4,roles[0]!.id,'review',{verdict:'pass'})],replay(a,'custom',records)).state.warnings.at(-1)?.code).toBe('CLOSED_ABSORB');
      expect(new Set(a.rules.map(r=>r.id)).size).toBe(a.rules.length);
      expect(a.catalog.actions.filter(a=>a.position==='first'&&a.outcome==='fail_design')[0]?.route).toBe('human');
    }
  });
  it('read_reviews alone preserves rules and primary delivery; alternative review predecessors remain separate',()=>{
    const d=custom('independent'),f=d.flows[0]!;
    const before=compile(d);(f.nodes.second as import('../../../src/protocol/workflow.js').ReviewNode).read_reviews=['first'];
    const after=compile(d);expect(after.rules).toEqual(before.rules);
    expect(after.catalog.positions.find(p=>p.position==='second')?.node).toMatchObject({review_of:'delivery',read_reviews:['first']});
    const first=f.nodes.first as import('../../../src/protocol/workflow.js').ReviewNode;
    f.nodes.alternative={...structuredClone(first),after:['alternate-work']};
    f.nodes['alternate-work']={kind:'work',role:'executor',deliver:['revision'],next:'alternative'};
    first.outcomes.fail_code='alternate-work';
    const second=f.nodes.second as import('../../../src/protocol/workflow.js').ReviewNode;
    second.after=['first','alternative'];second.review_of='previous_review';second.read_reviews=['first','alternative'];
    const m=compile(d);
    expect(m.catalog.positions.find(p=>p.position==='second')?.delivery_sources).toEqual(['alternate-work','implementing','revising']);
    const seq=[record(1,'architect','design'),record(2,'executor','code_changes'),record(3,'reviewer','review',{verdict:'fail_code'}),record(4,'executor','revision'),record(5,'reviewer','review',{verdict:'pass'}),record(6,'audit_b','review',{verdict:'pass'})];
    expect(selectReviewObject(m,f.id,seq,6)).toEqual({delivery:4,primary:5,read:[5]});
  });
  it('the public schema never accepts the internal accepted node',()=>{
    const d=scenario();d.flows[0]!.nodes.approved={kind:'accepted'} as unknown as WorkflowNode;
    expect(workflowDeclarationSchema.safeParse(d).success).toBe(false);
  });
  it('compiles with IO, clock and process inspection disabled',()=>{
    const declaration=scenario();
    const fail=()=>{throw Error('compiler attempted external observation');};
    const spies=[vi.spyOn(fs,'readFileSync').mockImplementation(fail),vi.spyOn(Date,'now').mockImplementation(fail),vi.spyOn(process,'cwd').mockImplementation(fail)];
    let actual:CompiledWorkflow;
    try {actual=compile(declaration);}finally {spies.forEach(s=>s.mockRestore());}
    expect(actual!).toEqual(current);
  });
});
