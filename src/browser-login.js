import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { Gateway } from './gateway.js';
import { FeishuError } from './errors.js';

const exec=promisify(execFile);
const helper=fileURLToPath(new URL('../skills/larkmate/scripts/chrome-login-macos.mjs',import.meta.url));
export const FEISHU_LOGIN_URL='https://www.feishu.cn/messenger/';
const fail=(code,message)=>{throw new FeishuError(code,message)};
async function helperCall(args) {
  try {const result=await exec(process.execPath,['--no-warnings',helper,...args],{timeout:45000,maxBuffer:16384});return JSON.parse(result.stdout)}
  catch(error){let message='Chrome login could not be checked.';try{message=JSON.parse(error.stderr).error||message}catch{}throw new FeishuError('CHROME_LOGIN_UNAVAILABLE',message)}
}
export async function browserLogin({credentialsFile,profile='Default',expectedUserId,timeoutSeconds=180,openBrowser=true,inspect,apply,launch,wait=delay,now=Date.now}={}) {
  if(!/^(Default|Profile [1-9][0-9]*)$/.test(profile))fail('INVALID_ARGUMENT','Use Default or a Chrome profile named Profile N.');
  if(!Number.isInteger(timeoutSeconds)||timeoutSeconds<5||timeoutSeconds>900)fail('INVALID_ARGUMENT','Login timeout must be between 5 and 900 seconds.');
  if(expectedUserId&&!/^[1-9][0-9]{0,18}$/.test(expectedUserId))fail('INVALID_ARGUMENT','Invalid expected user ID.');
  if(!inspect&&process.platform!=='darwin')fail('UNSUPPORTED_PLATFORM','Automatic browser login currently supports macOS Chrome only.');
  let existing=false, prior=null;
  let handle;try{handle=await open(credentialsFile,constants.O_RDONLY|constants.O_NOFOLLOW);const st=await handle.stat();
    if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o077)||st.size>1048576)throw Error('unsafe');
    const data=JSON.parse(await handle.readFile('utf8'));existing=true;
    if(typeof data.accountId==='string'&&/^\d+$/.test(data.accountId))prior=data.accountId;
    else if(typeof data.cookie==='string')try{prior=(await new Gateway({cookie:data.cookie}).authenticate()).id}catch{}
  }catch(error){if(error.code!=='ENOENT')fail('CREDENTIALS_UNAVAILABLE','Cannot inspect the existing credentials file.');}finally{await handle?.close()}
  const expected=expectedUserId||prior;
  if(prior&&expectedUserId&&prior!==expectedUserId)fail('ACCOUNT_MISMATCH','The expected user differs from the existing account.');
  inspect ||= ()=>helperCall(['--profile',profile]);
  apply ||= id=>helperCall(['--profile',profile,'--apply','--expect-user-id',id]);
  launch ||= ()=>exec('open',['-a','Google Chrome','--args',`--profile-directory=${profile}`,FEISHU_LOGIN_URL],{timeout:10000});
  if(openBrowser)try{await launch()}catch{fail('BROWSER_UNAVAILABLE','Cannot open Chrome; open the login URL manually or use --no-open.');}
  const end=now()+timeoutSeconds*1000;
  do {
    try {
      const result=await inspect(), user=result?.user;
      if(result?.status==='verified'&&/^\d+$/.test(user?.id||'')){
        if(expected&&expected!==user.id)fail('ACCOUNT_MISMATCH','The browser is signed in as a different account.');
        if(existing&&!expected)throw new FeishuError('ACCOUNT_CONFIRMATION_REQUIRED','Existing account could not be verified; repeat with --expect-user-id after confirming the browser account.',{user});
        const saved=await apply(user.id);if(saved?.status!=='updated'||saved?.user?.id!==user.id)fail('LOGIN_UNCONFIRMED','The browser login could not be confirmed.');
        return {status:'ready',user:saved.user};
      }
    }catch(error){
      if(error.code!=='CHROME_LOGIN_UNAVAILABLE'||!/No usable Feishu cookies|could not be validated/.test(error.message))throw error;
    }
    if(now()>=end)break;await wait(Math.min(3000,Math.max(1,end-now())));
  } while(now()<end);
  fail('LOGIN_TIMEOUT','Sign-in was not detected before the timeout; retry after signing in.');
}
