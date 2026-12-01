import { createHash, randomBytes } from 'node:crypto';
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Gateway } from './gateway.js';
import { FeishuError } from './errors.js';
import { browserLogin } from './browser-login.js';

const fail=(code,message)=>{throw new FeishuError(code,message)};
const hash=value=>createHash('sha256').update(value).digest('hex');
async function privateFile(path) {
  if(typeof process.getuid!=='function')fail('UNSUPPORTED_PLATFORM','Session refresh requires Unix owner and file permissions.');
  const directory=await lstat(dirname(path));
  if(!directory.isDirectory()||directory.isSymbolicLink()||directory.uid!==process.getuid()||(directory.mode&0o022))fail('CREDENTIALS_UNAVAILABLE','The credentials directory must be owner-controlled.');
  const st=await lstat(path);
  if(!st.isFile()||st.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&0o077)||st.size>1048576)fail('CREDENTIALS_UNAVAILABLE','Credentials must be an owner-only regular file.');
  return readFile(path,'utf8');
}
export async function refreshCredentials(path,{gatewayFactory=cookie=>new Gateway({cookie})}={}) {
  let text,data;try{text=await privateFile(path);data=JSON.parse(text)}catch(e){if(e instanceof FeishuError)throw e;fail('CREDENTIALS_UNAVAILABLE','Cannot read a private credentials file.');}
  if(!data||typeof data!=='object'||Array.isArray(data)||typeof data.cookie!=='string'||!data.cookie||/[\r\n]/.test(data.cookie))fail('CREDENTIALS_INVALID','The credentials file is invalid.');
  const gateway=gatewayFactory(data.cookie), user=await gateway.authenticate();
  if(data.accountId&&data.accountId!==user.id)fail('ACCOUNT_MISMATCH','The current login does not match the saved account.');
  const cookie=[...gateway.jar].map(([key,value])=>`${key}=${value}`).join('; ');
  const confirm=gatewayFactory(cookie), verified=await confirm.authenticate();
  if(!verified.id||verified.id!==user.id)fail('ACCOUNT_MISMATCH','The refreshed session did not match the original account.');
  const refreshed=[...confirm.jar].map(([key,value])=>`${key}=${value}`).join('; ');
  if(hash(await privateFile(path))!==hash(text))fail('CREDENTIALS_CHANGED','Credentials changed during refresh; retry after inspecting the account.');
  const temp=`${path}.${randomBytes(12).toString('hex')}.tmp`;
  try{await writeFile(temp,JSON.stringify({...data,cookie:refreshed,accountId:user.id})+'\n',{flag:'wx',mode:0o600});await rename(temp,path)}finally{await rm(temp,{force:true})}
  return {status:'refreshed',user:{id:user.id,name:user.name||null},note:'Some session cookies were refreshed; Feishu may still require login again.'};
}
export async function refreshWithRecovery(path,{recover=false,profile='Default',refresh=refreshCredentials,login=browserLogin}={}) {
  try{return await refresh(path)}catch(error){
    if(!recover||!(error.code==='AUTH_FAILED'||(error.code==='REQUEST_FAILED'&&error.details?.operation==='authenticate'&&error.details?.httpStatus===401)))throw error;
    await login({credentialsFile:path,profile,timeoutSeconds:10,openBrowser:false});
    return refresh(path);
  }
}
