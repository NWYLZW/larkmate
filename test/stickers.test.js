import test from 'node:test';
import assert from 'node:assert/strict';
import protobuf from 'protobufjs';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { LarkMateClient } from '../src/client.js';
import { Stickers } from '../src/stickers.js';
import { exportStickers } from '../src/export-stickers.js';
import { authorize, parsePolicy, startBroker, brokerProxy } from '../src/agent-broker.js';

const proto=await protobuf.load(fileURLToPath(new URL('../proto/lark.proto',import.meta.url)));
const encode=(type,data)=>proto.lookupType(type).encode(proto.lookupType(type).fromObject(data)).finish();
const decode=(type,data)=>proto.lookupType(type).decode(data);
const gif=Buffer.concat([Buffer.from('GIF89a','ascii'),Buffer.from('010203040506070809','hex')]);
const req=(command,service,method,...args)=>({command,service,method,args});
function fixture() {
  let stickers=[{key:'file_key',stickerId:'123',position:1,mode:1,image:{origin:{key:'file_key',width:56,height:56}}}];
  const calls=[];
  const gateway={encode,decode,timeoutMs:1000,async authenticate(){},async fetchImpl(url,options){
    assert.match(url,/^https:\/\/s3-imfile\.feishucdn\.com\/static-resource\/v1\//);
    assert.equal(options.redirect,'manual');assert.equal(options.headers.cookie,undefined);
    return new Response(gif,{status:200,headers:{'content-length':String(gif.length)}});
  },async call(command,type,body,options){calls.push({command,type,body,options});
    if(command===103)return {packet:{payload:encode('PullStickersResponse',{stickers,updateTime:'1234'})},requestId:'r'};
    if(command===5)return {packet:{payload:encode('PutMessageResponse',{message:{id:'888',chatId:body.chatId,type:10}})},requestId:'r'};
    if(command===100){const record={key:body.stickers?.[0]?.key||'new_key',stickerId:'124'};stickers=[record,...stickers];return {packet:{payload:encode('PutStickersResponse',{stickers:[record]})},requestId:'r'}}
    if(command===101){stickers=stickers.filter(x=>x.stickerId!==body.stickers[0].stickerId);return {packet:{payload:encode('DeleteStickersResponse',{})},requestId:'r'}}
    if(command===102){assert.deepEqual(body.stickers.map(x=>x.position),body.stickers.map((_,i)=>body.stickers.length-1-i));stickers=[...body.stickers].reverse().map((s,i)=>({...s,position:body.stickers.length-1-i}));return {packet:{payload:encode('PatchStickersResponse',{})},requestId:'r'}}
    throw Error('unexpected');
  }};
  return {gateway,calls,setStickers:x=>{stickers=x}};
}

test('saved stickers can be listed, sent, added, removed and decoded from messages',async()=>{
  const {gateway,calls}=fixture(),client=new LarkMateClient(gateway);
  const list=await client.stickerList();assert.equal(list.items[0].id,'123');assert.match(list.items[0].previewUrl,/^https:\/\/s3-imfile\.feishucdn\.com\//);
  const sent=await client.sendSticker({chatId:'5',stickerId:'123'});assert.equal(sent.status,'accepted');assert.equal(sent.messageId,'888');
  const request=calls.find(x=>x.command===5);assert.equal(request.body.type,10);assert.equal(request.body.content.fileKey,'file_key');assert.equal(request.options.version,'8.5.0');
  const added=await client.addSticker({key:'new_key'});assert.equal(added.status,'accepted');assert.equal(added.stickerId,'124');
  const removed=await client.removeSticker({stickerId:'124'});assert.equal(removed.status,'removed');assert.deepEqual((await client.stickerList()).items.map(x=>x.id),['123']);
  const content=encode('StickerContent',{key:'file_key',stickerId:'123'});
  const historyGateway={decode,async call(cmd){if(cmd===64)return {packet:{payload:encode('PullChatsByIdsResponse',{chats:{5:{id:'5',lastMessagePosition:1}}})}};return {packet:{payload:encode('PullMessagesByPositionsResponse',{messages:{1:{id:'888',type:10,content}}})}}}};
  const history=await new LarkMateClient(historyGateway).history({chatId:'5'});assert.equal(history.items[0].resource.stickerId,'123');assert.equal(history.items[0].resource.key,'file_key');
  const empty=fixture();empty.setStickers([]);assert.deepEqual((await new Stickers(empty.gateway).list()).items,[]);
});

test('moving a sticker preserves other order, detects changes and requires global authorization',async()=>{
  const f=fixture();f.setStickers([{key:'a',stickerId:'1',position:4},{key:'b',stickerId:'2',position:2},{key:'c',stickerId:'3',position:0}]);
  const stickers=new Stickers(f.gateway), result=await stickers.move({stickerId:'3',position:1});
  assert.equal(result.status,'moved');assert.equal(result.from,3);assert.deepEqual((await stickers.list()).items.map(x=>x.id),['3','1','2']);
  assert.equal((await stickers.move({stickerId:'3',position:1})).status,'unchanged');
  await assert.rejects(stickers.move({stickerId:'3',position:4}),{code:'INVALID_ARGUMENT'});
  const policy=parsePolicy({version:1,allow:['sticker-move'],allowGlobal:true});
  assert.doesNotThrow(()=>authorize(policy,req('sticker-move','client','moveSticker',{stickerId:'3',position:2})));
  assert.throws(()=>authorize(policy,req('sticker-move','client','moveSticker',{stickerId:'3',position:2,extra:true})),{code:'POLICY_DENIED'});
  assert.throws(()=>authorize(parsePolicy({version:1,allow:['sticker-move']}),req('sticker-move','client','moveSticker',{stickerId:'3',position:1})),{code:'POLICY_DENIED'});
  let count=0;const orig=f.gateway.call;f.gateway.call=async (...args)=>{if(args[0]===103&&++count===2)f.setStickers([{key:'z',stickerId:'9'}]);return orig(...args)};
  await assert.rejects(stickers.move({stickerId:'3',position:2}),{code:'STICKERS_CHANGED'});
});

test('downloads preserve original bytes and refuse overwrites or oversized responses',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'larkmate-sticker-download-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const {gateway}=fixture(),stickers=new Stickers(gateway),output=join(dir,'sticker');
  const result=await stickers.download({stickerId:'123',output});assert.equal(result.extension,'gif');assert.equal(result.mime,'image/gif');assert.deepEqual(await readFile(output),gif);
  await assert.rejects(stickers.download({stickerId:'123',output}),{code:'DOWNLOAD_WRITE_FAILED'});assert.deepEqual(await readFile(output),gif);
  await assert.rejects(stickers.download({stickerId:'123',output:join(dir,'too-large'),maxBytes:3}),{code:'FILE_TOO_LARGE'});
  await assert.rejects(stickers.download({stickerId:'../forged',output:join(dir,'bad')}),{code:'INVALID_ARGUMENT'});
});

test('bulk export writes numbered originals and a manifest, reports failures, and refuses an existing directory',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'larkmate-stickers-export-'));t.after(()=>rm(dir,{recursive:true,force:true}));const output=join(dir,'export');
  const client={async stickerList(){return {items:[{id:'1',key:'k1'},{id:'2',key:'k2'}],updateTime:'10'}},async downloadSticker({stickerId,output}){if(stickerId==='2')throw Object.assign(new Error('failure'),{code:'DOWNLOAD_FAILED'});await writeFile(output,gif);return {bytes:gif.length,extension:'gif',mime:'image/gif'}}};
  const result=await exportStickers(client,{output});assert.equal(result.status,'partial');assert.equal(result.saved,1);assert.equal(result.failed,1);
  const manifest=JSON.parse(await readFile(join(output,'manifest.json'),'utf8'));assert.equal(manifest.items[0].file,'0001-1.gif');assert.equal(manifest.items[1].error,'DOWNLOAD_FAILED');assert.deepEqual(await readFile(join(output,'0001-1.gif')),gif);
  await assert.rejects(exportStickers(client,{output}),{code:'EXPORT_WRITE_FAILED'});
});

test('sticker policies restrict global collection operations and chat targets',()=>{
  const policy=parsePolicy({version:1,allow:['stickers-list','sticker-send','sticker-add-file','sticker-download'],chatIds:['5'],allowGlobal:true});
  assert.doesNotThrow(()=>authorize(policy,req('stickers-list','client','stickerList')));
  assert.doesNotThrow(()=>authorize(policy,req('sticker-send','client','sendSticker',{chatId:'5',stickerId:'123'})));
  assert.throws(()=>authorize(policy,req('sticker-send','client','sendSticker',{chatId:'6',stickerId:'123'})),{code:'POLICY_DENIED'});
  assert.doesNotThrow(()=>authorize(policy,req('sticker-add-file','files','upload',{})));
  assert.doesNotThrow(()=>authorize(policy,req('sticker-download','files','downloadSticker',{stickerId:'123'})));
  assert.throws(()=>authorize(policy,req('sticker-download','files','downloadSticker',{stickerId:'123',output:'/private'})),{code:'POLICY_DENIED'});
  assert.throws(()=>authorize(parsePolicy({version:1,allow:['sticker-download']}),req('sticker-download','files','downloadSticker',{stickerId:'123'})),{code:'POLICY_DENIED'});
});

test('broker transfers sticker files without trusting caller file paths',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'larkmate-sticker-broker-'));let broker;t.after(async()=>{if(broker)await broker.close();await rm(dir,{recursive:true,force:true})});
  const socket=join(dir,'broker.sock'),tokenFile=join(dir,'token'),input=join(dir,'input.png'),output=join(dir,'download.gif'),token='a'.repeat(43);
  await writeFile(tokenFile,token,{mode:0o600});await writeFile(input,'sample');
  const policy=parsePolicy({version:1,allow:['sticker-add-file','sticker-download'],allowGlobal:true,maxFileBytes:100});
  let uploadPath,downloadPath;
  const client={async addStickerFile({path}){uploadPath=path;assert.equal(await readFile(path,'utf8'),'sample');return {status:'accepted'}},async downloadSticker({stickerId,output,maxBytes}){assert.equal(stickerId,'123');assert.equal(maxBytes,100);downloadPath=output;await writeFile(output,gif);return {bytes:gif.length,mime:'image/gif',extension:'gif'}}};
  broker=await startBroker({socketPath:socket,token,policy,getServices:async()=>({client})});let command='sticker-add-file';const proxy=brokerProxy(socket,'client',()=>command,tokenFile);
  assert.equal((await proxy.addStickerFile({path:input})).status,'accepted');assert.notEqual(uploadPath,input);
  command='sticker-download';const result=await proxy.downloadSticker({stickerId:'123',output});assert.equal(result.extension,'gif');assert.notEqual(downloadPath,output);assert.deepEqual(await readFile(output),gif);
});

test('CLI bulk export uses separately authorized broker list and download operations',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'larkmate-sticker-cli-'));let broker;t.after(async()=>{if(broker)await broker.close();await rm(dir,{recursive:true,force:true})});
  const socket=join(dir,'broker.sock'),tokenFile=join(dir,'token'),output=join(dir,'export'),token='b'.repeat(43);await writeFile(tokenFile,token,{mode:0o600});
  const policy=parsePolicy({version:1,allow:['stickers-list','sticker-download'],allowGlobal:true,maxFileBytes:100});
  const client={async stickerList(){return {items:[{id:'1',key:'k1'},{id:'2',key:'k2'}],updateTime:'10'}},async downloadSticker({output}){await writeFile(output,gif);return {bytes:gif.length,mime:'image/gif',extension:'gif'}}};
  broker=await startBroker({socketPath:socket,token,policy,getServices:async()=>({client})});
  const bin=fileURLToPath(new URL('../bin/larkmate.js',import.meta.url));
  const {stdout}=await promisify(execFile)(process.execPath,[bin,'--broker',socket,'--broker-token-file',tokenFile,'stickers-export','--output',output]);
  const result=JSON.parse(stdout);assert.equal(result.status,'exported');assert.equal(result.saved,2);
  const manifest=JSON.parse(await readFile(join(output,'manifest.json'),'utf8'));assert.equal(manifest.items.length,2);
  assert.deepEqual(await readFile(join(output,manifest.items[0].file)),gif);
});
