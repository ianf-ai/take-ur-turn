import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reapFixtureRuns } from '../../helpers/fixture-reaper.js';
import { writeNodeExecutable } from '../../helpers/executable.js';
import { RunStore, type HeadlessOwnership } from '../../../src/core/run/store.js';
import { startServer, type RunningServer } from '../../../src/app/server.js';
import { hubCreate, hubRead, hubPublish, hubDecide } from '../../../src/core/hub-client.js';
import { effectiveCloseDecisionVersion } from '../../../src/core/run/close-audit.js';
const builtControl=await import(path.resolve('dist/core/run/control.js')) as typeof import('../../../src/core/run/control.js');
const roots:string[]=[],servers:RunningServer[]=[];
afterEach(async()=>{
 const owned=roots.splice(0);
 try {await reapFixtureRuns(owned);}
 finally {for(const server of servers.splice(0))await server.close();vi.unstubAllEnvs();}
});
function root(){const value=mkdtempSync(path.join(os.tmpdir(),'tut-workflow-close-'));roots.push(value);return value;}
async function until(check:()=>boolean,ms=process.platform==='win32'?45000:8000){
 const end=performance.now()+ms;
 while(!check()){if(performance.now()>end)throw Error('condition timed out');await new Promise(resolve=>setTimeout(resolve,25));}
}
function fixtureAgent(r:string){
 const bin=path.join(r,'bin');mkdirSync(bin,{recursive:true});
 return writeNodeExecutable(path.join(bin,'codex'),process.platform==='win32'?'setTimeout(()=>{},120000)':'setTimeout(()=>{},30000)');
}
function ownership(role:string):HeadlessOwnership{return {schema:1,role,attempt_id:crypto.randomUUID(),base_version:1,trigger_version:1,route:{agent:'codex',args:[]},route_source:'task-cast',session_reason:'fixture'};}
async function spawnManaged(store:RunStore,agent:string,cwd:string,taskId:string,role:string){return builtControl.startRun(store,[agent,'sleep','30'],cwd,taskId,{headless:ownership(role)});}

for (const flow of ['full','direct','solo','design','custom'] as const) for (const decision of ['approve','close'] as const) for (const entrance of ['cli','mcp'] as const) {
  it(`${flow}: ${entrance} ${decision} stops the real owned run on the absorbing edge and audits the causal decision`, {timeout: process.platform==='win32'?120000:30000}, async()=>{
    const r=root(); vi.stubEnv('TUT_HUB_ROOT',r);
    const server=await startServer({root:path.join(r,'.context-hub'),port:0});servers.push(server);
    if(flow==='custom') {
      const {custom}=await import('../../core/hub/workflow-fixtures.js');const declaration=custom();
      for(const role of declaration.roles){role.skill=`${role.id}.md`;writeFileSync(path.join(r,role.skill),`Frozen ${role.id}`);}
      writeFileSync(path.join(r,'workflow.json'),JSON.stringify(declaration));
    }
    const task=await hubCreate(server.url,{...(flow==='custom'?{workflow:{path:'workflow.json'}}:{}),title:`${flow} ${entrance} ${decision}`,description:'fixture scope',creator:'test',role:'human',flow});
    const publish=async(role:string,type:string,extra={})=>hubPublish(server.url,{task_id:task.task_id,role,content_type:type,payload:{summary:type,body:'actual fixture delivery',...extra}});
    if(flow==='full'||flow==='design'||flow==='custom')await publish('architect','design');
    if(flow!=='design')await publish('executor','code_changes');
    if(flow!=='solo')await publish('reviewer','review',{verdict:'pass',ref_version:flow==='full'||flow==='custom'?2:1});
    if(flow==='custom')await publish('audit_b','review',{verdict:'pass',ref_version:2});
    await publish('human','note',{launch:{role:'executor',base_version:0,launch_mode:'headless'}});
    await publish('human','unexpected'); // ordinary warning must not swallow cleanup
    const store=new RunStore(r),runId=await spawnManaged(store,fixtureAgent(r),r,task.task_id,'executor');
    const { Notifier }=await import('../../../src/core/notifier/notifier.js');
    const logs:string[]=[];
    const notifier=new Notifier({url:server.url,interval:5,eventPort:0,stallTimeoutMin:30},{readLaunchMode:async()=>'detached',readLaunchCatchup:async()=>'off',channelsFor:()=>[],log:line=>logs.push(line)});
    try {
      await notifier.requestCompare(); // baseline is deliberately not a cleanup
      expect(store.read(runId).ended_at).toBeUndefined();
      if(entrance==='cli') {
        const {execFile}=await import('node:child_process');const {promisify}=await import('node:util');
        await promisify(execFile)(process.execPath,[path.resolve('dist/cli.js'),'decide',task.task_id,'--decision',decision,'--by','test','--url',server.url],{cwd:r,env:{...process.env,TUT_HUB_ROOT:r,TUT_HUB_URL:server.url}});
      } else await publish('human','decision',{decision});
      const closed=await hubRead(server.url,task.task_id),causal=effectiveCloseDecisionVersion(closed.versions,closed.workflow_snapshot);
      expect(closed.state_properties?.absorbing).toBe(true);expect(causal).toBeDefined();
      if(decision==='approve')expect(closed.state_properties?.terminal).toBe(true);
      await notifier.requestCompare(); // may observe the CLI's same edge; stop/audit stay idempotent
      await until(()=>store.read(runId).ended_at!==undefined);
      await until(()=>logs.some(line=>line.includes('close-stop audit'))||entrance==='cli');
      let after=await hubRead(server.url,task.task_id);
      for(let retry=0;retry<100&&!after.versions.some(record=>record.payload.operation==='close-stop');retry++) {await new Promise(resolve=>setTimeout(resolve,20));after=await hubRead(server.url,task.task_id);}
      const audits=after.versions.filter(record=>record.payload.operation==='close-stop');
      expect(audits).toHaveLength(1);expect(audits[0]!.payload.ref_version).toBe(causal);expect(audits[0]!.payload.close_version).toBe(causal);
      expect(audits[0]!.payload.body).toContain(`decision(${decision})`);
      await publish('executor','revision',{ref_version:1});await publish('human','decision',{decision:'close'});
      after=await hubRead(server.url,task.task_id);expect(effectiveCloseDecisionVersion(after.versions,after.workflow_snapshot)).toBe(causal);
      await notifier.requestCompare();expect(after.versions.filter(record=>record.payload.operation==='close-stop')).toHaveLength(1);
    } finally {await notifier.close();vi.unstubAllEnvs();}
  });
}

it('an illegal CLI approve leaves the real run alive until a later causal close', {timeout:process.platform==='win32'?120000:30000},async()=>{
 const r=root(),server=await startServer({root:path.join(r,'.context-hub'),port:0});servers.push(server);
 const task=await hubCreate(server.url,{title:'illegal approve',description:'scope',creator:'test',role:'human',flow:'direct'});
 const store=new RunStore(r),runId=await spawnManaged(store,fixtureAgent(r),r,task.task_id,'executor');
 const {Notifier}=await import('../../../src/core/notifier/notifier.js');const logs:string[]=[];
 vi.stubEnv('TUT_HUB_ROOT',r);
 const notifier=new Notifier({url:server.url,interval:5,eventPort:0,stallTimeoutMin:30},{readLaunchMode:async()=>'detached',readLaunchCatchup:async()=>'off',channelsFor:()=>[],log:line=>logs.push(line)});
 try {
  await notifier.requestCompare();
  const {execFile}=await import('node:child_process');const {promisify}=await import('node:util');
  await promisify(execFile)(process.execPath,[path.resolve('dist/cli.js'),'decide',task.task_id,'--decision','approve','--by','test','--url',server.url],{cwd:r,env:{...process.env,TUT_HUB_ROOT:r,TUT_HUB_URL:server.url}});
  await notifier.requestCompare();const unchanged=await hubRead(server.url,task.task_id);
  expect(unchanged.state_properties?.absorbing).toBe(false);expect(store.read(runId).ended_at).toBeUndefined();
  expect(unchanged.versions.some(record=>record.payload.operation==='close-stop')).toBe(false);
  await hubDecide(server.url,{task_id:task.task_id,decision:'close',by:'test'});await notifier.requestCompare();
  await until(()=>store.read(runId).ended_at!==undefined);
 }finally{await notifier.close();vi.unstubAllEnvs();}
});
