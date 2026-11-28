import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,readFile,writeFile,stat,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {parseListenRules,createRuleOutput,startListenService} from '../src/listen-modes.js';

test('rules invoke fixed filter and action with the matching event on stdin', async t=>{
 const dir=await mkdtemp(join(tmpdir(),'larkmate-rules-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const filter=join(dir,'filter.cjs'), action=join(dir,'action.cjs'), result=join(dir,'result.json');
 await writeFile(filter,"let s='';process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>process.exit(JSON.parse(s).text.includes('go')?0:1));");
 await writeFile(action,"let s='';process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>require('fs').writeFileSync(process.argv[2],s));");
 const config=parseListenRules({version:1,rules:[{name:'r',chatIds:['123'],senderIds:['7'],contains:'go',filter:{path:process.execPath,args:[filter]},run:{path:process.execPath,args:[action,result]}}]});
 const sink=createRuleOutput(config);sink.write(JSON.stringify({kind:'message',chatId:'999',senderId:'7',text:'go'})+'\n');sink.write(JSON.stringify({kind:'message',chatId:'123',senderId:'7',text:'go safely'})+'\n');sink.end();await once(sink,'finish');
 assert.equal(JSON.parse(await readFile(result,'utf8')).text,'go safely');
 const global=parseListenRules({version:1,rules:[{name:'x',run:{path:'/bin/true'}}]});
 assert.equal(global.allChats,true);assert.deepEqual(global.chatIds,[]);
 const empty=parseListenRules({version:1,rules:[{name:'x',chatIds:[],run:{path:'/bin/true'}}]});
 assert.equal(empty.allChats,true);assert.deepEqual(empty.chatIds,[]);
});

test('global and chat-specific rules keep their own matching scope', async t=>{
 const dir=await mkdtemp(join(tmpdir(),'larkmate-global-rules-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const action=join(dir,'action.cjs'),out=join(dir,'output');
 await writeFile(action,"let s='';process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>require('fs').appendFileSync(process.argv[2],s));");
 const config=parseListenRules({version:1,rules:[{name:'global',contains:'run',run:{path:process.execPath,args:[action,out]}},{name:'restricted',chatIds:['123'],contains:'run',run:{path:process.execPath,args:[action,out]}}]});
 assert.equal(config.allChats,true);assert.deepEqual(config.chatIds,[]);
 const sink=createRuleOutput(config);for(const id of ['123','456'])sink.write(JSON.stringify({kind:'message',chatId:id,senderId:'7',text:'run'})+'\n');sink.end();await once(sink,'finish');
 const events=(await readFile(out,'utf8')).trim().split('\n').map(JSON.parse);
 assert.deepEqual(events.map(e=>e.chatId),['123','123','456']);
});

test('local event service uses a private socket and cleans it up', async t=>{
 const dir=await mkdtemp(join(tmpdir(),'larkmate-events-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));const socket=join(dir,'events.sock');const service=await startListenService(socket);
 try{assert.equal((await stat(socket)).mode&0o077,0);await assert.rejects(startListenService(socket),{code:'LISTEN_SOCKET_EXISTS'});const response=await new Promise((resolve,reject)=>{let r=http.get({socketPath:socket,path:'/events'},resolve);r.on('error',reject)});let received=once(response,'data');service.output.write('{"kind":"message"}\n');assert.equal((await received)[0].toString(),'{"kind":"message"}\n');response.destroy();}finally{await service.close()}
 await assert.rejects(stat(socket),{code:'ENOENT'});
});

test('each socket subscriber receives only events matching its own filters', async t=>{
 const dir=await mkdtemp(join(tmpdir(),'larkmate-filters-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const service=await startListenService(join(dir,'events.sock'),{selfId:'9'});let first,second;
 const connect=path=>new Promise((resolve,reject)=>{const req=http.get({socketPath:service.path,path},resolve);req.on('error',reject)});
 try{
  first=await connect('/events?chat=123&sender=7&type=4&contains=go&excludeContains=skip&excludeSelf=true');
  second=await connect('/events?chat=456&chat=789');
  assert.equal(first.statusCode,200);assert.equal(second.statusCode,200);
  const readUntilGap=res=>new Promise((resolve,reject)=>{let buffer='',items=[];res.on('error',reject);res.on('data',chunk=>{buffer+=chunk;let lines=buffer.split('\n');buffer=lines.pop();for(const line of lines){const e=JSON.parse(line);items.push(e);if(e.reason==='global_coverage_unknown')resolve(items)}})});
  const a=readUntilGap(first),b=readUntilGap(second);
  for(const event of [
   {kind:'message',chatId:'123',senderId:'7',type:4,text:'go'},
   {kind:'message',chatId:'123',senderId:'7',type:4,text:'go skip'},
   {kind:'message',chatId:'123',senderId:'9',type:4,text:'go'},
   {kind:'message',chatId:'123',senderId:'7',type:5,text:'go'},
   {kind:'message',chatId:'456',senderId:'7',type:4,text:'other'},
   {kind:'message',chatId:'789',senderId:'7',type:4,text:'other'},
   {kind:'gap',chatId:'456',reason:'backfill_failed'},
   {kind:'gap',reason:'global_coverage_unknown'},
  ]) service.output.write(JSON.stringify(event)+'\n');
  const [one,two]=await Promise.all([a,b]);
  assert.deepEqual(one.filter(x=>x.kind==='message').map(x=>x.text),['go']);
  assert.equal(one.some(x=>x.reason==='backfill_failed'),false);
  assert.deepEqual(two.filter(x=>x.kind==='message').map(x=>x.chatId),['456','789']);
  assert.equal(two.some(x=>x.reason==='backfill_failed'),true);
  for(const path of ['/events?unknown=1','/events?chat=bad','/events?type=-1','/events?excludeSelf=maybe','/events?contains=a&contains=b']) {
    const invalid=await connect(path); assert.equal(invalid.statusCode,400); invalid.resume();
  }
 }finally{first?.destroy();second?.destroy();await service.close()}
});

test('excludeSelf is enforced using the service account and requires a known identity', async t=>{
 const dir=await mkdtemp(join(tmpdir(),'larkmate-self-filter-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const noIdentity=await startListenService(join(dir,'no-identity.sock'));
 const get=(service,path)=>new Promise((resolve,reject)=>{const req=http.get({socketPath:service.path,path},resolve);req.on('error',reject)});
 try{const rejected=await get(noIdentity,'/events?excludeSelf=true');assert.equal(rejected.statusCode,400);rejected.resume()}finally{await noIdentity.close()}
 const service=await startListenService(join(dir,'identity.sock'),{selfId:'9'});let response;
 try{response=await get(service,'/events?excludeSelf=true');const received=new Promise(resolve=>{let buffer='',events=[];response.on('data',chunk=>{buffer+=chunk;let lines=buffer.split('\n');buffer=lines.pop();for(const line of lines){const event=JSON.parse(line);events.push(event);if(event.kind==='gap')resolve(events)}})});
  for(const event of [{kind:'message',chatId:'123',senderId:'9',type:4},{kind:'message',chatId:'123',senderId:'7',type:4},{kind:'message',chatId:'123',senderId:null,type:4},{kind:'gap',reason:'global_coverage_unknown'}])service.output.write(JSON.stringify(event)+'\n');
  const events=await received;assert.deepEqual(events.filter(x=>x.kind==='message').map(x=>x.senderId),['7']);
 }finally{response?.destroy();await service.close()}
});
