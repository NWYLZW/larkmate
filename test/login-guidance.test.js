import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loginRecoveryAdvice } from '../src/auth-advice.js';
import { readLoginPreference,setLoginPreference } from '../src/login-preference.js';
import { FeishuError } from '../src/errors.js';

test('login advice is limited to missing credentials and confirmed authentication failures',()=>{
  const missing=new FeishuError('CREDENTIALS_UNAVAILABLE','missing',{reason:'not_configured'});
  const expired=new FeishuError('REQUEST_FAILED','expired',{operation:'authenticate',httpStatus:401});
  for(const error of [missing,expired,new FeishuError('AUTH_FAILED','expired')])assert.equal(loginRecoveryAdvice(error)?.action,'login-qr');
  assert.equal(loginRecoveryAdvice(expired,{direct:false}),null);
  assert.equal(loginRecoveryAdvice(expired,{environmentCookie:true}),null);
  assert.equal(loginRecoveryAdvice(new FeishuError('POLICY_DENIED','denied')),null);
  assert.equal(loginRecoveryAdvice(new FeishuError('REQUEST_FAILED','denied',{operation:'history',httpStatus:401})),null);
  assert.equal(loginRecoveryAdvice(new FeishuError('REQUEST_FAILED','offline',{operation:'authenticate',httpStatus:500})),null);
  assert.equal(loginRecoveryAdvice(new FeishuError('CREDENTIALS_UNAVAILABLE','unreadable')),null);
  assert.equal(loginRecoveryAdvice(new FeishuError('EFFECT_UNKNOWN','unknown',{httpStatus:401})),null);
  assert.equal(loginRecoveryAdvice(expired,{customCredentials:true}).reuseCredentialsFile,true);
  assert.equal(loginRecoveryAdvice(expired,{qrAvailable:false}).action,'configure_login');
});

test('auto-login preference is private, persistent, explicit, and scoped to a credentials file',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'larkmate-pref-')),file=join(dir,'credentials.json'),second=join(dir,'other.json');
  try {
    assert.deepEqual(await readLoginPreference(file),{configured:false,autoLogin:false});
    assert.deepEqual(await setLoginPreference(file,true),{configured:true,autoLogin:true});
    assert.deepEqual(await readLoginPreference(file),{configured:true,autoLogin:true});
    assert.deepEqual(await readLoginPreference(second),{configured:false,autoLogin:false});
    const path=`${file}.login-preference.json`;assert.equal((await lstat(path)).mode&0o777,0o600);
    await setLoginPreference(file,false);assert.deepEqual(await readLoginPreference(file),{configured:true,autoLogin:false});
    await chmod(path,0o644);await assert.rejects(readLoginPreference(file),{code:'LOGIN_PREFERENCE_UNAVAILABLE'});
    await chmod(path,0o600);await writeFile(path,'invalid',{mode:0o600});
    await assert.rejects(setLoginPreference(file,true),{code:'LOGIN_PREFERENCE_UNAVAILABLE'});assert.equal(await readFile(path,'utf8'),'invalid');
    const link=`${second}.login-preference.json`;await symlink(path,link);await assert.rejects(readLoginPreference(second),{code:'LOGIN_PREFERENCE_UNAVAILABLE'});
  } finally {await rm(dir,{recursive:true,force:true})}
});

test('CLI reports login recovery for a missing direct credential and persists the preference',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'larkmate-cli-pref-')),bin=fileURLToPath(new URL('../bin/larkmate.js',import.meta.url));
  const env={...process.env,LARKMATE_HOME:dir};for(const key of ['LARKMATE_COOKIE','LARKMATE_BROKER','LARKMATE_BROKER_TOKEN_FILE','LARKMATE_DELEGATE_OWNER','LARKMATE_DELEGATE_LAUNCHER'])delete env[key];
  const run=(...args)=>execFileSync(process.execPath,[bin,...args],{env,encoding:'utf8',stdio:['ignore','pipe','pipe']});
  try{
    let error;try{run('status')}catch(e){error=JSON.parse(e.stderr).error}
    assert.equal(error.recovery.kind,'login_required');assert.equal(error.recovery.action,'login-qr');
    assert.equal(JSON.parse(run('login-preference')).autoLogin,false);
    assert.equal(JSON.parse(run('login-preference','--auto','true')).autoLogin,true);
    assert.equal(JSON.parse(run('login-preference')).autoLogin,true);
    let custom;try{run('--credentials-file',join(dir,'custom.json'),'status')}catch(e){custom=JSON.parse(e.stderr).error}
    assert.equal(custom.recovery.reuseCredentialsFile,true);
  }finally{await rm(dir,{recursive:true,force:true})}
});
