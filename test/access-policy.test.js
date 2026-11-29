import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,readFile,writeFile,stat,rm,chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {createApiKey,loadAccessPolicy,parseAccessPolicy} from '../src/access-policy.js';
import {startApiService} from '../src/api-service.js';
import {startListenService} from '../src/listen-modes.js';

async function fixture(t) {
 const dir=await mkdtemp(join(tmpdir(),'larkmate-key-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const a=await createApiKey(join(dir,'a.key')),b=await createApiKey(join(dir,'b.key'));
 const aKey=(await readFile(a.output,'utf8')).trim(),bKey=(await readFile(b.output,'utf8')).trim(),path=join(dir,'policy.json');
 const raw={version:1,keys:[{name:'a',sha256:a.sha256,api:{version:1,allow:['history','send-file'],chatIds:['123']},events:[{chatIds:['123'],senderIds:['7'],types:[4]}]},{name:'b',sha256:b.sha256,events:[{chatIds:['456']}]}]};
 await writeFile(path,JSON.stringify(raw),{mode:0o600});return {dir,path,raw,aKey,bKey,a,b};
}
function callApi(port,key,body,extra={}) {return new Promise((resolve,reject)=>{const payload=Buffer.from(JSON.stringify(body)),req=http.request({host:'127.0.0.1',port,path:'/v1/call',method:'POST',headers:{'content-type':'application/json','content-length':payload.length,...(key?{'x-api-key':key}:{}),...extra}},res=>{let s='';res.on('data',x=>s+=x);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(s)}))});req.on('error',reject);req.end(payload)})}
function subscribe(socket,key,path='/events',method='GET',body) {return new Promise((resolve,reject)=>{const req=http.request({socketPath:socket,path,method,headers:{...(key?{'x-api-key':key}:{}),...(body?{'content-type':'application/json'}:{})}},resolve);req.on('error',reject);req.end(body&&JSON.stringify(body))})}

test('API keys are private, policies are protected, and scope schema fails closed',async t=>{
 const f=await fixture(t);assert.equal((await stat(f.a.output)).mode&0o077,0);assert.equal((await loadAccessPolicy(f.path)).keys.length,2);
 assert.throws(()=>parseAccessPolicy({version:1,keys:[{name:'x',sha256:f.a.sha256,events:[{}]}]}),{code:'ACCESS_POLICY_INVALID'});
 assert.throws(()=>parseAccessPolicy({version:1,keys:[{name:'x',sha256:f.a.sha256,events:[{allChats:true,chatIds:['123']}]}]}),{code:'ACCESS_POLICY_INVALID'});
 assert.throws(()=>parseAccessPolicy({version:1,keys:[{name:'x',sha256:f.a.sha256,events:[{chatIds:['123'],senderIds:[]}]}]}),{code:'ACCESS_POLICY_INVALID'});
 await chmod(f.path,0o666);await assert.rejects(loadAccessPolicy(f.path),{code:'ACCESS_POLICY_UNAVAILABLE'});
});

test('API service checks keys, command and chat scopes, and reloads policy per request',async t=>{
 const f=await fixture(t);let loads=0,calls=0;
 const service=await startApiService({policyPath:f.path,getServices:async()=>{loads++;return {client:{historyPages:async x=>{calls++;return {chatId:x.chatId,items:[]}}}}}});
 const req=chatId=>({command:'history',service:'client',method:'historyPages',args:[{chatId,limit:5}]});
 try{
  assert.equal((await callApi(service.port,null,req('123'))).status,401);
  assert.equal((await callApi(service.port,'x'.repeat(43),req('123'))).status,401);
  assert.equal((await callApi(service.port,f.bKey,req('123'))).status,403);
  assert.equal((await callApi(service.port,f.aKey,req('999'))).body.error.code,'POLICY_DENIED');assert.equal(loads,0);
  assert.equal((await callApi(service.port,f.aKey,req('123'))).body.data.chatId,'123');assert.equal(calls,1);
  assert.equal((await callApi(service.port,null,req('123'),{authorization:`Bearer ${f.aKey}`})).body.data.chatId,'123');assert.equal(calls,2);
  assert.equal((await callApi(service.port,f.aKey,req('123'),{authorization:`Bearer ${f.aKey}`})).status,401);
  const commands=await new Promise((resolve,reject)=>{const req=http.get({host:'127.0.0.1',port:service.port,path:'/v1/commands',headers:{'x-api-key':f.aKey}},res=>{let text='';res.on('data',x=>text+=x);res.on('end',()=>resolve(JSON.parse(text)))});req.on('error',reject)});
  assert.deepEqual(commands.items.map(x=>x.command).sort(),['history','send-file']);
  const spoof={...req('123'),method:'send'};assert.equal((await callApi(service.port,f.aKey,spoof)).body.error.code,'POLICY_DENIED');
  f.raw.keys=f.raw.keys.filter(x=>x.name!=='a');await writeFile(f.path,JSON.stringify(f.raw));
  assert.equal((await callApi(service.port,f.aKey,req('123'))).status,401);assert.equal(calls,2);
  await assert.rejects(startApiService({host:'0.0.0.0',policyPath:f.path,getServices:async()=>({})}),{code:'TLS_REQUIRED'});
 }finally{await service.close()}
});

test('API download checks the requested resource belongs to the authorized message',async t=>{
 const f=await fixture(t);f.raw.keys[0].api.allow.push('download-file');await writeFile(f.path,JSON.stringify(f.raw));
 let downloads=0;const service=await startApiService({policyPath:f.path,getServices:async()=>({client:{
  history:async()=>({items:[{position:1,id:'4',resource:{key:'attachment'}}]}),
  downloadFile:async ({output})=>{downloads++;await writeFile(output,'hello');return {bytes:5}},
 }})});
 const request=(meta)=>new Promise((resolve,reject)=>{const req=http.request({host:'127.0.0.1',port:service.port,path:'/v1/file',method:'POST',headers:{'x-api-key':f.aKey,'x-larkmate-file':Buffer.from(JSON.stringify(meta)).toString('base64url'),'content-type':'application/octet-stream','content-length':'0'}},res=>{let text='';res.on('data',x=>text+=x);res.on('end',()=>resolve({status:res.statusCode,text}))});req.on('error',reject);req.end()});
 try{const meta={command:'download-file',chatId:'123',messageId:'4',position:1,key:'attachment'};
  assert.deepEqual(await request(meta),{status:200,text:'hello'});assert.equal(downloads,1);
  assert.equal(JSON.parse((await request({...meta,key:'other'})).text).error.code,'POLICY_DENIED');
  assert.equal(JSON.parse((await request({...meta,chatId:'999'})).text).error.code,'POLICY_DENIED');assert.equal(downloads,1);
 }finally{await service.close()}
});

test('API file upload transfers bytes rather than trusting a caller path',async t=>{
 const f=await fixture(t);let received='';const service=await startApiService({policyPath:f.path,getServices:async()=>({client:{sendFile:async o=>{received=await readFile(o.path,'utf8');return {status:'submitted',chatId:o.chatId}}}})});
 try{const meta=Buffer.from(JSON.stringify({command:'send-file',chatId:'123',name:'a.txt',size:5})).toString('base64url');
  const response=await new Promise((resolve,reject)=>{const req=http.request({host:'127.0.0.1',port:service.port,path:'/v1/file',method:'POST',headers:{'x-api-key':f.aKey,'x-larkmate-file':meta,'content-type':'application/octet-stream','content-length':'5'}},res=>{let s='';res.on('data',x=>s+=x);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(s)}))});req.on('error',reject);req.end('hello')});
  assert.equal(response.status,200);assert.equal(received,'hello');
 }finally{await service.close()}
});

test('event service applies each key scope before filters and revokes active streams',async t=>{
 const f=await fixture(t);let lookups=0;
 const service=await startListenService(join(f.dir,'events.sock'),{selfId:'9',policyPath:f.path,resolveNames:async()=>{lookups++;return {senderName:'Alice'}}});let a,b;
 try{
  const missing=await subscribe(service.path,null);assert.equal(missing.statusCode,401);missing.resume();
  const invalid=await subscribe(service.path,'x'.repeat(43));assert.equal(invalid.statusCode,401);invalid.resume();
  a=await subscribe(service.path,f.aKey,'/events?senderRegex=.*');b=await subscribe(service.path,f.bKey);
  const collect=res=>new Promise(resolve=>{let s='',events=[];res.on('data',chunk=>{s+=chunk;const lines=s.split('\n');s=lines.pop();for(const line of lines){const event=JSON.parse(line);events.push(event);if(event.reason==='global_coverage_unknown')resolve(events)}})});
  const pa=collect(a),pb=collect(b);
  for(const event of [{kind:'message',chatId:'123',senderId:'7',type:4,text:'allowed a'}, {kind:'message',chatId:'123',senderId:'8',type:4,text:'wrong sender'}, {kind:'message',chatId:'123',senderId:'7',type:5,text:'wrong type'}, {kind:'message',chatId:'456',senderId:'7',type:4,text:'allowed b'}, {kind:'message',chatId:'999',senderId:'7',type:4,text:'forbidden'}, {kind:'gap',chatId:'999',reason:'backfill_failed'}, {kind:'gap',reason:'global_coverage_unknown'}])service.output.write(JSON.stringify(event)+'\n');
  const [ae,be]=await Promise.all([pa,pb]);assert.deepEqual(ae.filter(x=>x.kind==='message').map(x=>x.text),['allowed a']);assert.deepEqual(be.filter(x=>x.kind==='message').map(x=>x.text),['allowed b']);assert.equal(lookups,1);assert.equal(ae.some(x=>x.chatId==='999'),false);assert.equal(be.some(x=>x.chatId==='999'),false);
  a.on('error',()=>{});const closed=new Promise(resolve=>a.once('close',resolve));f.raw.keys=f.raw.keys.filter(x=>x.name!=='a');await writeFile(f.path,JSON.stringify(f.raw));service.output.write(JSON.stringify({kind:'message',chatId:'123',senderId:'7',type:4,text:'after revoke'})+'\n');await closed;
 }finally{a?.destroy();b?.destroy();await service.close()}
});

test('event authorization is checked again after delayed name lookup',async t=>{
 const f=await fixture(t);let release,started;const began=new Promise(resolve=>{started=resolve});
 const service=await startListenService(join(f.dir,'events.sock'),{selfId:'9',policyPath:f.path,resolveNames:async()=>{started();await new Promise(resolve=>{release=resolve});return {senderName:'Alice'}}});let response;
 try{response=await subscribe(service.path,f.aKey,'/events?senderName=Alice');let data='';response.on('data',x=>data+=x);response.on('error',()=>{});const closed=new Promise(resolve=>response.once('close',resolve));
  service.output.write(JSON.stringify({kind:'message',chatId:'123',senderId:'7',type:4,text:'must not leak'})+'\n');await began;
  f.raw.keys=f.raw.keys.filter(x=>x.name!=='a');await writeFile(f.path,JSON.stringify(f.raw));release();await closed;assert.equal(data.includes('must not leak'),false);
 }finally{response?.destroy();await service.close()}
});

test('API keys select their own account and policy changes do not cross accounts',async t=>{
 const f=await fixture(t),aFile=join(f.dir,'account-a.json'),bFile=join(f.dir,'account-b.json');
 f.raw.keys[0].credentialsFile=aFile;f.raw.keys[1].credentialsFile=bFile;f.raw.keys[1].api={version:1,allow:['history'],chatIds:['123']};
 await writeFile(f.path,JSON.stringify(f.raw));
 const service=await startApiService({policyPath:f.path,getServices:async file=>({client:{historyPages:async()=>({account:file})}})});
 const body={command:'history',service:'client',method:'historyPages',args:[{chatId:'123',limit:5}]};
 try{
  assert.equal((await callApi(service.port,f.aKey,body)).body.data.account,aFile);
  assert.equal((await callApi(service.port,f.bKey,body)).body.data.account,bFile);
  f.raw.keys[0].credentialsFile=bFile;await writeFile(f.path,JSON.stringify(f.raw));
  assert.equal((await callApi(service.port,f.aKey,body)).body.data.account,bFile);
 }finally{await service.close()}
});

test('event key bound to a different account cannot subscribe or continue receiving',async t=>{
 const f=await fixture(t),aFile=join(f.dir,'account-a.json'),bFile=join(f.dir,'account-b.json');
 const third=await createApiKey(join(f.dir,'unbound.key')),thirdKey=(await readFile(third.output,'utf8')).trim();
 f.raw.keys[0].credentialsFile=aFile;f.raw.keys[1].credentialsFile=bFile;f.raw.keys.push({name:'unbound',sha256:third.sha256,events:[{allChats:true}]});await writeFile(f.path,JSON.stringify(f.raw));
 const service=await startListenService(join(f.dir,'accounts.sock'),{selfId:'9',policyPath:f.path,credentialsFile:aFile});let a;
 try{
  const denied=await subscribe(service.path,f.bKey);assert.equal(denied.statusCode,403);denied.resume();
  const unbound=await subscribe(service.path,thirdKey);assert.equal(unbound.statusCode,403);unbound.resume();
  a=await subscribe(service.path,f.aKey);assert.equal(a.statusCode,200);a.on('error',()=>{});const closed=new Promise(resolve=>a.once('close',resolve));
  f.raw.keys[0].credentialsFile=bFile;await writeFile(f.path,JSON.stringify(f.raw));
  service.output.write(JSON.stringify({kind:'message',chatId:'123',senderId:'7',type:4,text:'not delivered'})+'\n');await closed;
 }finally{a?.destroy();await service.close()}
});

test('listener activates credentials only after authorization and releases them after idle',async t=>{
 const f=await fixture(t);let starts=0,stops=0;
 const service=await startListenService(join(f.dir,'lazy.sock'),{policyPath:f.path,onStart:async()=>{starts++;await new Promise(r=>setTimeout(r,10));return {selfId:'9'}},onIdle:()=>{stops++}});let first,second;
 try{
  const bad=await subscribe(service.path,'x'.repeat(43));assert.equal(bad.statusCode,401);bad.resume();assert.equal(starts,0);
  const wrong=await subscribe(service.path,f.aKey,'/other');assert.equal(wrong.statusCode,404);wrong.resume();assert.equal(starts,0);
  first=await subscribe(service.path,f.aKey);assert.equal(first.statusCode,200);assert.equal(starts,1);
  second=await subscribe(service.path,f.aKey);assert.equal(second.statusCode,200);assert.equal(starts,1);
  first.destroy();first=null;await new Promise(r=>setTimeout(r,25));assert.equal(stops,0);
  second.destroy();second=null;for(let n=0;n<50&&!stops;n++)await new Promise(r=>setTimeout(r,10));assert.equal(stops,1);
  first=await subscribe(service.path,f.aKey);assert.equal(first.statusCode,200);assert.equal(starts,2);
  first.on('error',()=>{});const closed=new Promise(resolve=>first.once('close',resolve));f.raw.keys=f.raw.keys.filter(x=>x.name!=='a');await writeFile(f.path,JSON.stringify(f.raw));
  await closed;for(let n=0;n<50&&stops<2;n++)await new Promise(r=>setTimeout(r,10));assert.equal(stops,2);
 }finally{first?.destroy();second?.destroy();await service.close()}
});

test('a key revoked during listener activation cannot subscribe',async t=>{
 const f=await fixture(t);let release,started,stops=0;const began=new Promise(r=>{started=r});
 const service=await startListenService(join(f.dir,'race.sock'),{policyPath:f.path,onStart:async()=>{started();await new Promise(r=>{release=r});return {selfId:'9'}},onIdle:()=>{stops++}});
 try{const pending=subscribe(service.path,f.aKey);await began;f.raw.keys=f.raw.keys.filter(x=>x.name!=='a');await writeFile(f.path,JSON.stringify(f.raw));release();const response=await pending;assert.equal(response.statusCode,403);response.resume();assert.equal(stops,1);}
 finally{await service.close()}
});
