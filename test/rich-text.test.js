import test from 'node:test';
import assert from 'node:assert/strict';
import protobuf from 'protobufjs';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readRichText } from '../src/rich-text.js';
import { LarkMateClient } from '../src/client.js';
import { authorize, parsePolicy } from '../src/agent-broker.js';
import { exportMessages } from '../src/export-messages.js';

const proto = await protobuf.load(fileURLToPath(new URL('../proto/lark.proto', import.meta.url)));
const encode = (name, value) => proto.lookupType(name).encode(proto.lookupType(name).fromObject(value)).finish();
const decode = (name, value) => proto.lookupType(name).decode(value);

test('send rich text includes user mentions, mention-all and indexed links', async () => {
  let request;
  const g = { encode, decode, async authenticate() {}, async call(command, type, body, options) {
    assert.equal(command, 5); assert.equal(options.version, '8.5.0');
    request = decode(type, encode(type, body)); return { packet: {}, requestId: 'id' };
  } };
  const c = new LarkMateClient(g);
  await c.sendRich({ chatId: '5', title: '标题', segments: [
    { type: 'text', text: 'Hi ' }, { type: 'mention', userId: '7', text: '@Alice' },
    { type: 'text', text: ' ' }, { type: 'mention', userId: 'all', text: '@所有人' },
    { type: 'link', text: '参考', url: 'https://example.com/' },
  ] });
  assert.equal(request.type, 2); assert.equal(request.content.title, '标题');
  const rich = request.content.richText;
  assert.equal(rich.atIds.length, 2); assert.equal(rich.anchorIds.length, 1);
  assert.deepEqual(rich.atIds.map(id => decode('AtProperty', rich.elements.dictionary[id].property).userId), ['7', 'all']);
  assert.equal(decode('AnchorProperty', rich.elements.dictionary[rich.anchorIds[0]].property).href, 'https://example.com/');
  await c.send({ chatId:'5', text:'@所有人 hello', mentions:[{id:'all',name:'所有人'}] });
  assert.equal(decode('AtProperty', request.content.richText.elements.dictionary[request.content.richText.atIds[0]].property).userId,'all');
  await assert.rejects(c.sendRich({chatId:'5',segments:[{type:'link',text:'bad',url:'javascript:alert(1)'}]}),{code:'INVALID_ARGUMENT'});
  await assert.rejects(c.sendRich({chatId:'5',segments:[{type:'mention',text:'bad',userId:'invalid'}]}),{code:'INVALID_ARGUMENT'});
});

test('reading nested rich text extracts mentions and links and reports unknown segments', () => {
  const dictionary = {
    p:{tag:3,childIds:['a','b','c']},
    a:{tag:1,property:encode('TextProperty',{content:'Hi '})},
    b:{tag:5,property:encode('AtProperty',{userId:'7',content:'@Alice'})},
    c:{tag:6,property:encode('AnchorProperty',{href:'https://example.com/',textContent:'link'})},
  };
  const result = readRichText({decode}, {elementIds:['p'],elements:{dictionary}});
  assert.equal(result.text,'Hi @Alicelink'); assert.equal(result.textIncomplete,false);
  assert.deepEqual(result.segments.filter(x=>x.type!=='text'),[{type:'mention',text:'@Alice',userId:'7'},{type:'link',text:'link',url:'https://example.com/'}]);
  dictionary.p.childIds.push('missing');
  assert.equal(readRichText({decode},{elementIds:['p'],elements:{dictionary}},'server text').textIncomplete,true);
  assert.equal(readRichText({decode},{elementIds:['p'],elements:{dictionary}},'server text').text,'server text');
  dictionary.p.childIds=['p'];
  assert.equal(readRichText({decode},{elementIds:['p'],elements:{dictionary}}).textIncomplete,true);
});

test('restricted broker policies apply to rich sends and embedded mentions', () => {
  const policy = parsePolicy({version:1,allow:['send-rich'],chatIds:['5']});
  const req = segments => ({command:'send-rich',service:'client',method:'sendRich',args:[{chatId:'5',segments}]});
  assert.doesNotThrow(()=>authorize(policy,req([{type:'link',text:'x',url:'https://example.com'}])));
  assert.throws(()=>authorize(policy,req([{type:'mention',text:'@all',userId:'all'}])),{code:'POLICY_DENIED'});
  assert.throws(()=>authorize(policy,{...req([]),args:[{chatId:'6',segments:[]}]}),{code:'POLICY_DENIED'});
  assert.throws(()=>authorize(policy,req({type:'text'})),{code:'POLICY_DENIED'});
});

test('markdown export retains rich text titles and links', async t => {
  const dir=await mkdtemp(join(tmpdir(),'larkmate-rich-export-')); t.after(()=>rm(dir,{recursive:true,force:true}));
  const output=join(dir,'out.md');
  const client={async historyPages(){return {items:[{id:'1',position:1,type:2,title:'标题',text:'参考',textIncomplete:false,segments:[{type:'link',text:'参考',url:'https://example.com/'}]}],scannedPositions:1,omittedPositions:0,missingTimestamps:0,incompleteText:0,nextStart:null,nextLimit:null}}};
  await exportMessages(client,{chatId:'5',output});
  const text=await readFile(output,'utf8'); assert.match(text,/标题/); assert.match(text,/\[参考\]\(https:\/\/example.com\/\)/);
});

test('history finds post titles and reports incomplete rich text during filtering', async () => {
  const body=encode('PostContent',{title:'发布计划',richText:{elementIds:['a'],elements:{dictionary:{a:{tag:1,property:encode('TextProperty',{content:'正文'})}}}}});
  const unknown=encode('TextContent',{richText:{elementIds:['missing']}});
  const g={decode,async call(command){if(command===64)return {packet:{payload:encode('PullChatsByIdsResponse',{chats:{5:{id:'5',lastMessagePosition:2}}})}};return {packet:{payload:encode('PullMessagesByPositionsResponse',{messages:{1:{id:'1',type:2,content:body},2:{id:'2',type:4,content:unknown}}})}}}};
  const page=await new LarkMateClient(g).historyPages({chatId:'5',limit:2,query:'发布'});
  assert.equal(page.items.length,1);assert.equal(page.items[0].title,'发布计划');assert.equal(page.incompleteText,1);
});
