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
  for(const path of ['/events?unknown=1','/events?__proto__=x','/events?constructor=x','/events?chat=bad','/events?type=-1','/events?excludeSelf=maybe','/events?textRegex=%28']) {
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

test('name and regex subscriptions support grouped conditions and fail closed when names are missing', async t=>{
 const dir=await mkdtemp(join(tmpdir(),'larkmate-name-filters-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const service=await startListenService(join(dir,'events.sock'),{selfId:'9',resolveNames:async event=>({chatName:{'123':'重点群','456':'其他群'}[event.chatId]||null,senderName:{'7':'张三','8':'李四','10':'DevOps'}[event.senderId]||null})});let response;
 try{
  const body=JSON.stringify({anyOf:[{chatNames:['重点群'],senderNames:['张三','李四'],textRegex:'^修复'}, {chatIds:['456'],senderRegex:'^Dev',contains:['发布','上线']}]});
  response=await new Promise((resolve,reject)=>{const req=http.request({socketPath:service.path,path:'/events',method:'POST',headers:{'content-type':'application/json'}},resolve);req.on('error',reject);req.end(body)});
  assert.equal(response.statusCode,200);
  const received=new Promise((resolve,reject)=>{let buffer='',events=[];response.on('error',reject);response.on('data',chunk=>{buffer+=chunk;let lines=buffer.split('\n');buffer=lines.pop();for(const line of lines){const e=JSON.parse(line);events.push(e);if(e.reason==='global_coverage_unknown')resolve(events)}})});
  for(const event of [
   {kind:'message',id:'1',chatId:'123',senderId:'7',type:4,text:'修复一'},
   {kind:'message',id:'2',chatId:'123',senderId:'8',type:4,text:'修复二'},
   {kind:'message',id:'3',chatId:'123',senderId:'7',type:4,text:'其他'},
   {kind:'message',id:'4',chatId:'456',senderId:'10',type:4,text:'准备发布'},
   {kind:'message',id:'5',chatId:'456',senderId:'6',type:4,text:'准备发布'},
   {kind:'gap',reason:'global_coverage_unknown'}])service.output.write(JSON.stringify(event)+'\n');
  const events=await received;
  assert.deepEqual(events.filter(x=>x.kind==='message').map(x=>x.id),['1','2','4']);
  assert.equal(events.some(x=>x.reason==='name_unavailable'),true);
  const invalid=await new Promise((resolve,reject)=>{const req=http.request({socketPath:service.path,path:'/events',method:'POST',headers:{'content-type':'application/json'}},resolve);req.on('error',reject);req.end(JSON.stringify({senderRegex:'(?=a)'}))});assert.equal(invalid.statusCode,400);invalid.resume();
 }finally{response?.destroy();await service.close()}
});

test('large ID lists and rule sets have no fixed item count limit', async t=>{
 const dir=await mkdtemp(join(tmpdir(),'larkmate-many-rules-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const {loadListenRules}=await import('../src/listen-modes.js');
 const ids=Array.from({length:1500},(_,i)=>String(i+1));
 const file=join(dir,'rules.json');await writeFile(file,JSON.stringify({version:1,rules:Array.from({length:150},(_,i)=>({name:'rule-'+i,chatIds:i===0?ids:['1'],senderIds:i===0?ids:['2'],run:{path:'/bin/true'}}))}),{mode:0o600});
 const config=await loadListenRules(file);assert.equal(config.rules.length,150);assert.equal(config.chatIds.length,1500);
});

test('rules accept multiple sender names, text regex and nested boolean combinations', async t=>{
 const dir=await mkdtemp(join(tmpdir(),'larkmate-name-rules-'));t.after(()=>rm(dir,{recursive:true,force:true}));const action=join(dir,'action.cjs'),out=join(dir,'out');
 await writeFile(action,"let s='';process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>require('fs').appendFileSync(process.argv[2],s));");
 const config=parseListenRules({version:1,rules:[{name:'r',senderNames:['张三','李四'],textRegex:['^修复','^上线'],not:{chatNames:['忽略群']},run:{path:process.execPath,args:[action,out]}}]});
 const sink=createRuleOutput({...config,selfId:'9',resolveNames:async e=>({senderName:{'7':'张三','8':'李四','9':'王五'}[e.senderId],chatName:e.chatId==='123'?'重点群':'忽略群'})});
 for(const event of [{kind:'message',chatId:'123',senderId:'7',text:'修复问题'},{kind:'message',chatId:'123',senderId:'8',text:'上线完成'},{kind:'message',chatId:'123',senderId:'9',text:'修复问题'},{kind:'message',chatId:'456',senderId:'7',text:'修复问题'}])sink.write(JSON.stringify(event)+'\n');
 sink.end();await once(sink,'finish');const events=(await readFile(out,'utf8')).trim().split('\n').map(JSON.parse);
 assert.deepEqual(events.map(e=>e.senderId),['7','8']);
});

test('POST subscriptions accept large ID lists and reject invalid regular expressions', async t=>{
 const dir=await mkdtemp(join(tmpdir(),'larkmate-large-filter-'));t.after(()=>rm(dir,{recursive:true,force:true}));const service=await startListenService(join(dir,'events.sock'),{selfId:'9'});let response;
 try{const ids=Array.from({length:1500},(_,i)=>String(i+1));const request=body=>new Promise((resolve,reject)=>{const req=http.request({socketPath:service.path,path:'/events',method:'POST',headers:{'content-type':'application/json'}},resolve);req.on('error',reject);req.end(JSON.stringify(body))});
 response=await request({chatIds:ids,senderIds:ids,anyOf:[{contains:['修复','上线']},{textRegex:'^发布'}]});assert.equal(response.statusCode,200);
 const received=new Promise(resolve=>response.once('data',chunk=>resolve(JSON.parse(chunk.toString()))));service.output.write(JSON.stringify({kind:'message',chatId:'1499',senderId:'1498',type:4,text:'发布中'})+'\n');assert.equal((await received).text,'发布中');
 const bad=await request({textRegex:'('});assert.equal(bad.statusCode,400);bad.resume();
 }finally{response?.destroy();await service.close()}
});

test('ID alternatives still match when name lookup fails, but unknown negations fail closed', async()=>{
 const {compileFilter,filterMatches}=await import('../src/listen-filter.js');
 const f=compileFilter({senderIds:['7'],senderNames:['张三']});
 assert.equal(filterMatches(f,{senderId:'7',senderName:null},'9'),true);
 assert.equal(filterMatches(f,{senderId:'8',senderName:null},'9'),null);
 assert.equal(filterMatches(compileFilter({not:{senderNames:['张三']}}),{senderId:'8',senderName:null},'9'),null);
 assert.equal(filterMatches(compileFilter({anyOf:[{senderIds:['7']},{senderNames:['张三']}]}),{senderId:'7',senderName:null},'9'),true);
 assert.equal(filterMatches(compileFilter({allOf:[{senderIds:['6']},{senderNames:['张三']}]}),{senderId:'7',senderName:null},'9'),false);
 assert.equal(filterMatches(compileFilter({excludeTextRegex:'secret'}),{text:'partial',textIncomplete:true},'9'),null);
 assert.equal(filterMatches(compileFilter({not:{contains:'secret'}}),{text:'partial',textIncomplete:true},'9'),null);
 assert.equal(filterMatches(compileFilter({anyOf:[{senderIds:['7']},{textRegex:'secret'}]}),{senderId:'7',textIncomplete:true},'9'),true);
});

test('message text filters include a post title without changing body regex anchors', async () => {
  const {compileFilter,filterMatches}=await import('../src/listen-filter.js');
  const event={title:'发布计划',text:'正文',textIncomplete:false};
  assert.equal(filterMatches(compileFilter({contains:'发布'}),event,'9'),true);
  assert.equal(filterMatches(compileFilter({textRegex:'^正文$'}),event,'9'),true);
  assert.equal(filterMatches(compileFilter({excludeContains:'发布'}),event,'9'),false);
});
