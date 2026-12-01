import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readFile,rm,stat,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { QrSession,qrLogin } from '../src/qr-login.js';

test('QR session binds poll to its private flow and restricts cookie domains',async()=>{
  const calls=[];const fetchImpl=async(url,options)=>{calls.push({url,options});const h=new Headers();h.append('set-cookie','swp_csrf_token=csrf-secret; Domain=feishu.cn; Path=/');h.append('set-cookie','bad=bad; Domain=evil.example; Path=/');
    if(url.endsWith('/accounts/qrlogin/init'))h.set('x-flow-key','private-flow');
    const data=url.endsWith('/accounts/qrlogin/init')?{next_step:'qr_login_polling',step_info:{token:'12345678-abcd'}}:url.endsWith('/accounts/qrlogin/polling')?{next_step:'qr_login_polling',step_info:{status:1}}:{};
    return new Response(JSON.stringify(url.endsWith('/accounts/csrf')?{code:0}:{code:0,data}),{status:200,headers:h})};
  const session=new QrSession({fetchImpl});const qr=await session.start();assert.deepEqual(JSON.parse(qr),{qrlogin:{token:'12345678-abcd'}});
  assert.equal((await session.poll()).step_info.status,1);assert.equal(calls[2].options.headers['x-flow-key'],'private-flow');
  assert.match(session.cookieHeader('internal-api-lark-api.feishu.cn'),/swp_csrf_token=csrf-secret/);assert.doesNotMatch(session.cookieHeader('accounts.feishu.cn'),/bad=/);
  assert.equal(calls.every(c=>c.options.redirect==='manual'),true);
});

function fakeSession(steps){return {async start(){return JSON.stringify({qrlogin:{token:'test-token-123'}})},async poll(){return steps.shift()},cookieHeader(){return 'session=private-cookie'}}}
const gatewayFactory=cookie=>({jar:new Map(cookie.split('; ').map(s=>s.split('='))),async authenticate(){return {id:'123',name:'A'}}});
test('QR login streams events and atomically saves the verified account without leaking credentials',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'larkmate-qr-test-')),file=join(dir,'credentials.json'),png=join(dir,'login.png'),events=[];
  try{const session=fakeSession([{next_step:'qr_login_polling',step_info:{status:1}},{next_step:'qr_login_polling',step_info:{status:2}},{next_step:'enter_app',step_info:{}}]);
    const result=await qrLogin({credentialsFile:file,outputPath:png,session,gatewayFactory,emit:x=>events.push(x)});
    assert.equal(result.status,'ready');assert.deepEqual(events.map(x=>x.event),['qr','waiting','scanned','ready']);
    assert.equal((await stat(png)).mode&0o777,0o600);assert.equal((await readFile(png)).subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    const data=JSON.parse(await readFile(file,'utf8'));assert.equal(data.accountId,'123');assert.equal(data.cookie,'session=private-cookie');assert.equal((await stat(file)).mode&0o777,0o600);
    assert.doesNotMatch(JSON.stringify(events),/private-cookie|test-token-123/);
  }finally{await rm(dir,{recursive:true,force:true})}
});
test('QR login refuses mismatched accounts, incomplete extra steps, and unconfirmed replacements',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'larkmate-qr-test-')),file=join(dir,'credentials.json');
  try{await writeFile(file,JSON.stringify({cookie:'old'}),{mode:0o600});const original=await readFile(file,'utf8');
    const expiredFactory=cookie=>cookie==='old'?{async authenticate(){throw Error('expired')}}:gatewayFactory(cookie);
    await assert.rejects(qrLogin({credentialsFile:file,expectedUserId:'987',session:fakeSession([{next_step:'enter_app'}]),gatewayFactory:expiredFactory}),{code:'ACCOUNT_MISMATCH'});
    await assert.rejects(qrLogin({credentialsFile:file,session:fakeSession([{next_step:'enter_app'}]),gatewayFactory:expiredFactory,confirmAccount:async()=>false}),{code:'ACCOUNT_CONFIRMATION_REQUIRED'});
    await assert.rejects(qrLogin({credentialsFile:file,session:fakeSession([{next_step:'user_list'}]),gatewayFactory:expiredFactory}),{code:'ADDITIONAL_LOGIN_STEP'});
    assert.equal(await readFile(file,'utf8'),original);
    const ok=await qrLogin({credentialsFile:file,session:fakeSession([{next_step:'enter_app'}]),gatewayFactory:expiredFactory,confirmAccount:async user=>user.id==='123'});assert.equal(ok.status,'ready');
  }finally{await rm(dir,{recursive:true,force:true})}
});
test('QR login does not overwrite credentials changed while the user is scanning',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'larkmate-qr-test-')),file=join(dir,'credentials.json');
  try{await writeFile(file,JSON.stringify({cookie:'old',accountId:'123'}),{mode:0o600});
    const session=fakeSession([]);session.poll=async()=>{await writeFile(file,JSON.stringify({cookie:'newer',accountId:'123'}),{mode:0o600});return {next_step:'enter_app'}};
    await assert.rejects(qrLogin({credentialsFile:file,session,gatewayFactory}),{code:'CREDENTIALS_CHANGED'});
    assert.equal(JSON.parse(await readFile(file,'utf8')).cookie,'newer');
  }finally{await rm(dir,{recursive:true,force:true})}
});
