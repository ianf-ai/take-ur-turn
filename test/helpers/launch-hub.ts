/** Legacy launcher behavior fixtures now supply an explicit, isolated workflow Hub. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { createRequestHandler } from '../../src/app/http.js';
import { Store } from '../../src/hub/store.js';
const native = promisify(execFile);
const endpoints=new Map<string,string>();
export const fixtureHubUrl=(root:string)=>endpoints.get(root) ?? "http://127.0.0.1:1";
export async function fixtureExecFile(file: string, args: readonly string[] = [], options: any = {}): Promise<{stdout:string;stderr:string}> {
  const launchArgs = path.basename(file) === 'launch.sh' ? args : args[0]?.endsWith('cli.js') && args[1] === 'launch' ? args.slice(2) : undefined;
  const positional=launchArgs?.filter(value=>value!=='--fresh');
  if (!positional || !positional[0] || positional[0].startsWith('-') || !positional[1] || positional[1].startsWith('-') || options.env?.TUT_HUB_URL !== 'http://127.0.0.1:1') return native(file, [...args], {encoding:'utf8',...options}).then(result=>({stdout:String(result.stdout),stderr:String(result.stderr)}));
  const [id,role] = positional;
  const requestedRoot = (options.env?.TUT_HUB_ROOT ?? options.cwd) as string | undefined;
  const temporary = !requestedRoot || ![os.tmpdir(), '/tmp', '/private/tmp'].some(base=>path.resolve(requestedRoot).startsWith(path.resolve(base)+path.sep));
  const root = !temporary ? requestedRoot! : await mkdtemp(path.join(os.tmpdir(),'tut-launch-hub-'));
  const dataRoot=await mkdtemp(path.join(os.tmpdir(),'tut-launch-data-'));
  const store = new Store(path.join(dataRoot,'.context-hub'));
  const handler=createRequestHandler({store,root:path.join(root,'.context-hub')});
  const server=createServer(handler);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const running={url:`http://127.0.0.1:${(server.address() as {port:number}).port}`,close:async()=>{await Promise.allSettled([...handler.transports].map(t=>t.close()));await new Promise<void>(resolve=>server.close(()=>resolve()));}};
  endpoints.set(root,running.url);
  try {
    if (!(await store.listTasks()).some(task=>task.task_id===id)) {
      await store.createTask({title:id,description:'launcher fixture scope',creator:'test',role:'human',flow:role==='architect'?'full':'direct'});
      if(role==='reviewer')await store.append(id,{role:'executor',content_type:'code_changes',payload:{summary:'fixture implementation',body:'fixture implementation'}});
    }
    const result = await native(file,[...args],{encoding:'utf8',...options,env:{...options.env,TUT_HUB_ROOT:root,TUT_HUB_URL:running.url}});
    return {stdout:String(result.stdout),stderr:String(result.stderr)};
  } finally {await running.close();await rm(dataRoot,{recursive:true,force:true});if(temporary)await rm(root,{recursive:true,force:true});}
}

/** Give a unit-injected state/log fixture a real child-side workflow endpoint. */
export async function fixtureInvocationChild<T>(invocation: import('../../src/protocol/launch-types.js').LaunchInvocation, run: (invocation: import('../../src/protocol/launch-types.js').LaunchInvocation, options?: any)=>Promise<T>, options?: any):Promise<T> {
  if (!invocation.workflow) return run(invocation,options);
  const {fixtureSnapshot}=await import('./frozen-workflow.js');
  const {bindLegacyFixture}=await import('./legacy-workflow.js');
  const flow=['full','direct','solo','design'].find(flow=>fixtureSnapshot(flow).digest===invocation.workflow!.digest);
  if(!flow) return run(invocation,options);
  const temporary=await mkdtemp(path.join(os.tmpdir(),'tut-invocation-hub-'));
  const store=new Store(path.join(temporary,'.context-hub'));
  const task=await store.createTask({title:invocation.task_id,description:'child workflow fixture',creator:'test',role:'human',flow});
  await bindLegacyFixture(store,store.root,task.task_id);
  const append=(role:string,type:string,extra={})=>store.append(task.task_id,{role,content_type:type,payload:{summary:type,body:'child fixture evidence',...extra}});
  const wanted=invocation.workflow.position;
  if(wanted!=='designing'&&(flow==='full'||flow==='design'))await append('architect','design');
  if(['reviewing','revising','pending_approval'].includes(wanted)&&flow!=='design')await append('executor','code_changes');
  if(wanted==='revising')await append('reviewer','review',{verdict:'fail_code',ref_version:1});
  if(wanted==='pending_approval'&&flow!=='solo')await append('reviewer','review',{verdict:'pass',ref_version:1});
  const handler=createRequestHandler({store,root:path.join(invocation.context.hubRoot,'.context-hub')});
  const server=createServer(handler);await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{return await run({...invocation,hub_url:`http://127.0.0.1:${(server.address() as {port:number}).port}`},options);}
  finally{await Promise.allSettled([...handler.transports].map(t=>t.close()));await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(temporary,{recursive:true,force:true});}
}
