import { env } from "cloudflare:workers";
import { beforeAll,expect,it } from "vitest";
import { accountApp } from "../../worker/accountApp";
import { initializeDefaultAccount } from "../../worker/services/initializeAccount";
import { uuidv7 } from "../../src/api/client";
const origin="http://local.test",password="test-local-password";
const bindings={...env,APP_ENV:"development",LOGIN_RATE_LIMITER:{limit:async()=>({success:true})}};
let headers:Record<string,string>;
const call=(path:string,method="GET",body?:unknown,protocol=true)=>accountApp.request(origin+path,{method,headers:{Origin:origin,"Content-Type":"application/json",...headers,...(protocol?{"X-Uranus-Local-Protocol":"1"}:{})},...(body?{body:JSON.stringify(body)}:{})},bindings);
beforeAll(async()=>{
  await env.DB.prepare("UPDATE uranus_runtime_state SET mode='frozen',maintenance_id='local-http' WHERE id=1").run();await initializeDefaultAccount(env.DB,{email:"admin@example.com",password,maintenanceId:"local-http"});await env.DB.prepare("UPDATE uranus_runtime_state SET mode='normal',maintenance_id=NULL WHERE id=1").run();
  const response=await call("/api/session","POST",{email:"admin@example.com",password});const session=await response.json<{csrfToken:string}>();headers={Cookie:response.headers.get("Set-Cookie")!.split(";")[0]!,"X-CSRF-Token":session.csrfToken};
});
it("enforces local capability and content guards through real authenticated HTTP routes",async()=>{
  const folder=await (await call("/api/folders","POST",{name:"Local",storage:"local"})).json<{id:number}>();
  const created=await call("/api/notes","POST",{operation_id:uuidv7(),folder_id:folder.id,title:""});expect(created.status).toBe(201);const note=await created.json<{id:number}>();
  for(const [path,method,body] of [
    [`/api/notes/${note.id}`,"PATCH",{operation_id:uuidv7(),expected_revision:1,content:{type:"doc"}}],
    [`/api/notes/${note.id}/versions`,"POST",{operation_id:uuidv7()}],
    [`/api/notes/${note.id}/stats`,"GET",undefined],
    ["/api/import/markdown","POST",{operation_id:uuidv7(),folder_id:folder.id,markdown:"private"}],
  ] as const){const response=await call(path,method,body);expect(response.status).toBe(409);expect((await response.json<{error:{code:string}}>()).error.code).toBe("LOCAL_CONTENT");}
  expect((await call(`/api/notes/${note.id}/versions`)).status).toBe(200);
  const remove={operation_id:uuidv7(),expected_revision:1};expect((await call(`/api/notes/${note.id}`,"DELETE",remove,false)).status).toBe(409);expect((await call(`/api/notes/${note.id}`,"DELETE",remove)).status).toBe(200);
  expect((await call("/api/notes/empty-trash","POST",{operation_id:uuidv7()},false)).status).toBe(409);
  const accepted=await call("/api/notes/empty-trash","POST",{operation_id:uuidv7()});expect(accepted.status).toBe(202);const job=await accepted.json<{job_id:string;target_count:number}>();expect(job.target_count).toBe(1);
  const page=await call(`/api/maintenance/jobs/${job.job_id}/targets?limit=50`);expect(page.status).toBe(200);expect((await page.json<{items:unknown[]}>()).items).toHaveLength(1);
});
