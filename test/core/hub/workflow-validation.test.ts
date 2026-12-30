import { describe,it,expect } from 'vitest';
import { compile, validateWorkflow, WorkflowCompileError } from '../../../src/hub/workflow-compiler.js';
import { workflowDeclarationSchema } from '../../../src/protocol/workflow-schema.js';
import { scenario,custom } from './workflow-fixtures.js';

// Mutations deliberately use untyped JSON to exercise the actual public boundary.
type Json=Record<string,any>;
function rejects(input:unknown,part?:string) {
  try {compile(input);throw Error('unexpected successful compilation');}
  catch(e) {
    expect(e).toBeInstanceOf(WorkflowCompileError);
    const diagnostics=(e as WorkflowCompileError).diagnostics;
    expect(diagnostics.length).toBeGreaterThan(0);
    expect(diagnostics.every(d=>d.path.startsWith('/')&&d.reason.length>0)).toBe(true);
    if(part)expect(diagnostics.some(d=>d.path.includes(part))).toBe(true);
  }
}
describe('workflow declaration static boundary',()=>{
  it.each(['delivery','previous_review'] as const)('rejects an initial %s review without a preceding record',mode=>{
    const d=mode==='delivery'?scenario():custom('previous');
    d.flows=[d.flows[0]!];
    const flow=d.flows[0]!;flow.start=mode==='delivery'?'reviewing':'second';
    for(const validate of [validateWorkflow,compile]) {
      expect(()=>validate(d)).toThrow(WorkflowCompileError);
      try {validate(d);}catch(e) {
        expect((e as WorkflowCompileError).diagnostics).toContainEqual(expect.objectContaining({code:'REFERENCE',path:'/flows/0/start',reference:flow.start,reason:expect.stringMatching(/initial.*delivery/i)}));
      }
    }
  });
  it.each(['\ud800','\udc00','prefix-\ud800-suffix','\udc00\ud800'])('diagnoses malformed JSON identifiers %j at flow and node paths',bad=>{
    for(const target of ['flow','node'] as const) {
      const d=scenario(),flow=d.flows[0]!;
      if(target==='flow')flow.id=bad;
      else {
        flow.nodes[bad]=flow.nodes.closed!;delete flow.nodes.closed;
        const gate=flow.nodes.pending_approval;
        if(gate?.kind!=='gate')throw Error('missing gate fixture');gate.approve=bad;
      }
      const input=JSON.parse(JSON.stringify(d));
      const path=target==='flow'?'/flows/0/id':`/flows/0/nodes/${bad}`;
      expect(workflowDeclarationSchema.safeParse(input).success).toBe(false);
      for(const validate of [validateWorkflow,compile]) {
        expect(()=>validate(input)).toThrow(WorkflowCompileError);
        try {validate(input);}catch(e) {
          expect((e as WorkflowCompileError).diagnostics).toContainEqual(expect.objectContaining({code:'STRUCTURE',path,reference:bad,reason:expect.stringMatching(/surrogate/i)}));
        }
      }
    }
  });
  it('compiles normal Chinese and paired emoji flow/node identifiers',()=>{
    const d=scenario(),flow=d.flows[0]!;
    flow.id='开发流程😀';flow.nodes['完成🚀']=flow.nodes.closed!;delete flow.nodes.closed;
    const gate=flow.nodes.pending_approval;
    if(gate?.kind!=='gate')throw Error('missing gate fixture');gate.approve='完成🚀';
    const input=JSON.parse(JSON.stringify(d)),machine=compile(input);
    expect(workflowDeclarationSchema.safeParse(input).success).toBe(true);
    expect(machine.initial[flow.id]).toBe('designing');
    expect(machine.states[flow.id]!['完成🚀']).toMatchObject({kind:'closed',absorbing:true});
    expect(machine.catalog.actions.find(a=>a.flow===flow.id&&a.outcome==='approve')?.to).toBe('完成🚀');
  });
  const structural:[string,(d:Json)=>void,string][]=[
    ['version',d=>d.protocol_version=2,'protocol_version'],
    ['top-level extension',d=>d.script='run','/script'],
    ['no roles',d=>d.roles=[],'roles'],
    ['no flows',d=>d.flows=[],'flows'],
    ['duplicate role',d=>d.roles.push(d.roles[0]),'roles'],
    ['duplicate flow',d=>d.flows.push(d.flows[0]),'flows'],
    ['unknown role field',d=>d.roles[0].shell=true,'roles'],
    ['empty skill',d=>d.roles[0].skill=' ','skill'],
    ['bad route',d=>d.roles[0].default_route='codex | cat','default_route'],
    ['unknown route key',d=>d.roles[0].default_route={agent:'codex',args:[],script:'x'},'default_route'],
    ['invalid argument',d=>d.roles[0].default_route={agent:'codex',args:['$(pwd)']},'default_route'],
    ['unknown flow field',d=>d.flows[0].parallel=true,'flows'],
    ['empty nodes',d=>d.flows[0].nodes={ },'nodes'],
    ['unknown node field',d=>d.flows[0].nodes.implementing.script='x','nodes'],
    ['mixed deliveries',d=>d.flows[0].nodes.implementing.deliver=['design','revision'],'deliver'],
    ['duplicate deliveries',d=>d.flows[0].nodes.implementing.deliver=['revision','revision'],'deliver'],
    ['empty deliveries',d=>d.flows[0].nodes.implementing.deliver=[],'deliver'],
    ['unsupported delivery',d=>d.flows[0].nodes.implementing.deliver=['note'],'deliver'],
    ['unused role',d=>d.roles.push({id:'unused',name:'unused',skill:'x',default_route:'pi'}),'roles'],
    ['unknown role',d=>d.flows[0].nodes.implementing.role='missing','role'],
    ['missing start',d=>d.flows[0].start='missing','start'],
    ['missing exception gate',d=>d.flows[0].exception_gate='missing','exception_gate'],
    ['work as exception gate',d=>d.flows[0].exception_gate='implementing','exception_gate'],
    ['missing next',d=>d.flows[0].nodes.implementing.next='missing','next'],
    ['bad reference role',d=>d.flows[1].nodes.implementing.references[0].role='missing','references'],
    ['bad reference type',d=>d.flows[1].nodes.implementing.references[0].deliver='review','references'],
    ['reference shadows delivery',d=>d.flows[0].nodes.designing.references=[{role:'architect',deliver:'design'}],'references'],
    ['missing outcome',d=>delete d.flows[0].nodes.reviewing.outcomes.fail_code,'outcomes'],
    ['extra outcome',d=>d.flows[0].nodes.reviewing.outcomes.retry='revising','outcomes'],
    ['different success destinations',d=>d.flows[0].nodes.reviewing.outcomes.blocked_external='designing','outcomes'],
    ['missing failure target',d=>d.flows[0].nodes.reviewing.outcomes.fail_code='missing','outcomes'],
    ['wrong failure delivery',d=>d.flows[0].nodes.reviewing.outcomes.fail_code='designing','outcomes'],
    ['wrong design failure',d=>d.flows[0].nodes.reviewing.outcomes.fail_design='implementing','outcomes'],
    ['human route to work',d=>d.flows[0].nodes.reviewing.outcomes.fail_code={human:'implementing'},'outcomes'],
    ['implicit gate failure',d=>d.flows[0].nodes.reviewing.outcomes.fail_code='pending_approval','outcomes'],
    ['human success',d=>d.flows[0].nodes.reviewing.outcomes.pass={human:'pending_approval'},'outcomes'],
    ['wrong withdrawal author',d=>d.flows[0].nodes.reviewing.withdraw.role='architect','withdraw'],
    ['wrong withdrawal target',d=>d.flows[0].nodes.reviewing.withdraw.to='designing','withdraw'],
    ['missing withdrawal target',d=>d.flows[0].nodes.reviewing.withdraw.to='missing','withdraw'],
    ['unknown withdrawal field',d=>d.flows[0].nodes.reviewing.withdraw.always=true,'withdraw'],
    ['unreachable node',d=>d.flows[0].nodes.orphan={kind:'work',role:'architect',deliver:['design'],next:'implementing'},'orphan'],
    ['success cycle hidden by close',d=>d.flows[0].nodes.implementing.next='designing','nodes'],
    ['review success cycle without work root',d=>{const n=d.flows[0].nodes.reviewing;n.outcomes.pass=n.outcomes.blocked_external='reviewing';n.after.push('reviewing');},'nodes'],
    ['gate rejects to review',d=>d.flows[0].nodes.pending_approval.reject='reviewing','reject'],
  ];
  it.each(structural)('rejects %s',(name,mutate,path)=>{const d=scenario() as Json;mutate(d);rejects(d,path);});
  it.each(['human','host','__proto__','prototype','constructor','Executor','bad role','1worker'])('rejects reserved or invalid role %s',role=>{
    const d=scenario() as Json;d.roles[0].id=role;rejects(d,'roles');
    expect(workflowDeclarationSchema.safeParse(d).success).toBe(false);
  });
  it.each(['__proto__','prototype','constructor'])('rejects pollution key %s before record parsing can drop it',key=>{
    const d=scenario() as Json;Object.defineProperty(d.flows[0].nodes,key,{enumerable:true,value:{kind:'closed'}});
    rejects(d,key);expect(workflowDeclarationSchema.safeParse(d).success).toBe(false);
  });
  const endpoints:[string,(n:Json)=>void,string][]=[
    ['accepted',n=>n.closed.kind='accepted','kind'],
    ['dangling approve',n=>n.pending_approval.approve='absent','approve'],
    ['approve to work',n=>n.pending_approval.approve='implementing','approve'],
    ['closed outgoing edge',n=>n.closed.next='implementing','closed'],
    ['work bypasses approval',n=>n.implementing.next='closed','next'],
    ['review bypasses approval',n=>n.reviewing.outcomes.pass=n.reviewing.outcomes.blocked_external='closed','outcomes'],
    ['second closed',n=>n.done={kind:'closed'},'nodes'],
  ];
  it.each(endpoints)('rejects endpoint violation: %s',(name,mutate,path)=>{const d=scenario() as Json;mutate(d.flows[0].nodes);rejects(d,path);});
  // The sixteen review-contract negatives from adopted design v12, with original distinctions retained.
  const continuous:[string,(n:Json)=>void][]=[
    ['after replaces actual predecessor',n=>n.second.after=['implementing']],
    ['duplicate after',n=>n.second.after=['first','first']],
    ['after adds a non-predecessor',n=>n.second.after=['first','revising']],
    ['read successor',n=>n.first.read_reviews=['second']],
    ['read missing position',n=>n.second.read_reviews=['absent']],
    ['read work',n=>n.second.read_reviews=['implementing']],
    ['read self',n=>n.second.read_reviews=['second']],
    ['duplicate readable review',n=>n.second.read_reviews=['first','first']],
    ['read string',n=>n.second.read_reviews='first'],
    ['unknown review_of',n=>n.second.review_of='latest_review'],
    ['previous without explicit read',n=>n.second.review_of='previous_review'],
    ['previous with a work predecessor',n=>{n.first.review_of='previous_review';n.first.read_reviews=[];}],
    ['read field on work',n=>n.implementing.read_reviews=[]],
    ['old subjects',n=>n.second.subjects=['first']],
    ['null review_of',n=>n.second.review_of=null],
    ['null read_reviews',n=>n.second.read_reviews=null],
  ];
  it.each(continuous)('rejects continuous review: %s',(name,mutate)=>{const d=custom() as Json;mutate(d.flows[0].nodes);rejects(d);});
  it('rejects unrelated reviews and cross-flow references',()=>{
    const d=custom() as Json,n=d.flows[0].nodes;
    n.designing.next='early';n.early={kind:'review',role:'architect',after:['designing'],outcomes:{pass:'implementing',blocked_external:'implementing',fail_code:'revising',fail_design:'designing'}};
    n.second.read_reviews=['early'];rejects(d,'read_reviews');
    delete n.second.read_reviews;n.second.read_reviews=['other/first'];rejects(d,'read_reviews');
  });
  it('rejects cyclic input with a path instead of a stack overflow',()=>{
    const d=scenario() as Json;d.self=d;rejects(d,'self');
  });
  it.each(['roles','flows'])('rejects sparse %s arrays without throwing a native error',field=>{
    const d=scenario() as Json;d[field]=new Array(1);rejects(d,field);
  });
  it('rejects inherited declaration fields outside the JSON contract',()=>{
    rejects(Object.create(scenario()));
  });
});
