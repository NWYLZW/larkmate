import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { FeishuError } from './errors.js';

const invalid=()=>{throw new FeishuError('LOGIN_PREFERENCE_UNAVAILABLE','Cannot safely access the login preference.');};
async function directory(path,create) {
  if(typeof process.getuid!=='function')throw new FeishuError('UNSUPPORTED_PLATFORM','Login preferences require Unix file permissions.');
  const parent=dirname(path);if(create)await mkdir(parent,{recursive:true,mode:0o700});
  let st;try{st=await lstat(parent)}catch(error){if(error.code==='ENOENT'&&!create)return false;invalid()}
  if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&0o077))invalid();return true;
}
export async function readLoginPreference(credentialsFile) {
  const path=`${credentialsFile}.login-preference.json`;if(!await directory(path,false))return {configured:false,autoLogin:false};
  let file;try{file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);const st=await file.stat();
    if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o077)||st.size>4096)invalid();
    const data=JSON.parse(await file.readFile('utf8'));
    if(!data||typeof data!=='object'||Array.isArray(data)||Object.keys(data).some(k=>!['version','autoLogin'].includes(k))||data.version!==1||typeof data.autoLogin!=='boolean')invalid();
    return {configured:true,autoLogin:data.autoLogin};
  }catch(error){if(error.code==='ENOENT')return {configured:false,autoLogin:false};if(error instanceof FeishuError)throw error;invalid()}finally{await file?.close()}
}
export async function setLoginPreference(credentialsFile,autoLogin) {
  if(typeof autoLogin!=='boolean')throw new FeishuError('INVALID_ARGUMENT','Auto-login preference must be true or false.');
  const path=`${credentialsFile}.login-preference.json`;await directory(path,true);await readLoginPreference(credentialsFile);
  const temp=`${path}.${randomBytes(12).toString('hex')}.tmp`;
  try{await writeFile(temp,JSON.stringify({version:1,autoLogin})+'\n',{mode:0o600,flag:'wx'});await rename(temp,path)}finally{await rm(temp,{force:true})}
  return {configured:true,autoLogin};
}
