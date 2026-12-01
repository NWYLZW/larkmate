import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readFile,rm,symlink,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { refreshCredentials,refreshWithRecovery } from '../src/auth.js';
import { browserLogin } from '../src/browser-login.js';
import { FeishuError } from '../src/errors.js';

test('refresh saves verified rotated cookies, protects account identity and refuses changed files',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'larkmate-refresh-test-')),path=join(dir,'credentials.json');
  try {
    await writeFile(path,JSON.stringify({cookie:'session=old',extra:'preserved'}),{mode:0o600});
    let calls=0;const gatewayFactory=cookie=>({jar:new Map(cookie.split('; ').map(v=>v.split('='))),async authenticate(){calls++;this.jar.set('rotated',String(calls));return {id:'123',name:'A'}}});
    const result=await refreshCredentials(path,{gatewayFactory});assert.equal(result.status,'refreshed');const file=JSON.parse(await readFile(path,'utf8'));
    assert.equal(file.extra,'preserved');assert.equal(file.accountId,'123');assert.match(file.cookie,/rotated=2/);
    await assert.rejects(refreshCredentials(path,{gatewayFactory:cookie=>({jar:new Map(),async authenticate(){return{id:'999'}}})}),{code:'ACCOUNT_MISMATCH'});
    const saved=await readFile(path,'utf8');let n=0;const concurrent=cookie=>({jar:new Map([['session','x']]),async authenticate(){if(++n===2)await writeFile(path,saved+' ');return{id:'123'}}});
    await assert.rejects(refreshCredentials(path,{gatewayFactory:concurrent}),{code:'CREDENTIALS_CHANGED'});
    const linked=join(dir,'link');await symlink(path,linked);await assert.rejects(refreshCredentials(linked,{gatewayFactory}),{code:'CREDENTIALS_UNAVAILABLE'});
  }finally{await rm(dir,{recursive:true,force:true})}
});

test('automatic Chrome recovery only runs for expired authentication and only when enabled',async()=>{
  let calls=0,logins=0;const refresh=async()=>{if(!calls++)throw new FeishuError('REQUEST_FAILED','expired',{operation:'authenticate',httpStatus:401});return {status:'refreshed'}};
  const login=async args=>{logins++;assert.equal(args.openBrowser,false);assert.equal(args.credentialsFile,'/example')};
  assert.equal((await refreshWithRecovery('/example',{recover:true,refresh,login})).status,'refreshed');assert.equal(logins,1);
  await assert.rejects(refreshWithRecovery('/example',{recover:true,refresh:async()=>{throw new FeishuError('REQUEST_FAILED','offline',{operation:'authenticate',httpStatus:500})},login}),{code:'REQUEST_FAILED'});
  await assert.rejects(refreshWithRecovery('/example',{recover:false,refresh:async()=>{throw new FeishuError('AUTH_FAILED','expired')},login}),{code:'AUTH_FAILED'});
  assert.equal(logins,1);
});

test('browser login waits for a valid profile and never applies a mismatched account',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'larkmate-login-test-')),path=join(dir,'credentials.json');
  try {
    let checks=0,applied=0,clock=0;
    const inspect=async()=>{if(!checks++)throw new FeishuError('CHROME_LOGIN_UNAVAILABLE','Chrome login could not be validated');return{status:'verified',user:{id:'123',name:'A'}}};
    const apply=async id=>{applied++;return{status:'updated',user:{id,name:'A'}}};
    const result=await browserLogin({credentialsFile:path,openBrowser:false,inspect,apply,now:()=>clock,wait:async n=>{clock+=n},timeoutSeconds:5});
    assert.equal(result.status,'ready');assert.equal(applied,1);
    await writeFile(path,JSON.stringify({cookie:'session=x',accountId:'987'}),{mode:0o600});
    await assert.rejects(browserLogin({credentialsFile:path,openBrowser:false,inspect:async()=>({status:'verified',user:{id:'123'}}),apply}),{code:'ACCOUNT_MISMATCH'});
    assert.equal(applied,1);
    await writeFile(path,JSON.stringify({}),{mode:0o600});
    await assert.rejects(browserLogin({credentialsFile:path,openBrowser:false,inspect:async()=>({status:'verified',user:{id:'123'}}),apply}),{code:'ACCOUNT_CONFIRMATION_REQUIRED'});
    assert.equal(applied,1);
  }finally{await rm(dir,{recursive:true,force:true})}
});
