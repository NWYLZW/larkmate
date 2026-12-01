import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import QRCode from 'qrcode';
import { Gateway } from './gateway.js';
import { FeishuError } from './errors.js';

const ORIGIN='https://accounts.feishu.cn', REDIRECT='https://www.feishu.cn/messenger/';
const fail=(code,message)=>{throw new FeishuError(code,message)};
const digest=value=>createHash('sha256').update(value).digest('hex');
const isId=id=>typeof id==='string'&&/^[1-9]\d{0,18}$/.test(id);

// A QR login has its own in-memory jar and flow key; no user-supplied network targets are accepted.
export class QrSession {
  constructor({fetchImpl=fetch,timeoutMs=30000}={}){this.fetchImpl=fetchImpl;this.timeoutMs=timeoutMs;this.cookies=new Map();this.flowKey='';}
  cookieHeader(host) {
    return [...this.cookies.values()].filter(c=>c.hostOnly?c.domain===host:host===c.domain||host.endsWith(`.${c.domain}`)).map(c=>`${c.name}=${c.value}`).join('; ');
  }
  absorb(headers,host='accounts.feishu.cn') {
    for(const line of headers?.getSetCookie?.()||[]){const [pair,...attributes]=line.split(';');const i=pair.indexOf('=');if(i<=0)continue;
      const name=pair.slice(0,i).trim(),value=pair.slice(i+1),domainAttr=attributes.map(x=>x.trim()).find(x=>/^domain=/i.test(x));
      const domain=domainAttr?domainAttr.slice(7).replace(/^\./,'').toLowerCase():host;
      if(!/^[!#$%&'*+.^_`|~\w-]+$/.test(name)||/[\r\n;]/.test(value)||!(host===domain||host.endsWith(`.${domain}`))||!['feishu.cn','accounts.feishu.cn'].includes(domain))continue;
      const key=`${domain}\0${name}`;if(attributes.some(x=>/^\s*max-age=0\s*$/i.test(x)))this.cookies.delete(key);else this.cookies.set(key,{name,value,domain,hostOnly:!domainAttr});
    }
  }
  async request(path,data,{signal}={}) {
    if(!['/accounts/csrf','/accounts/qrlogin/init','/accounts/qrlogin/polling','/accounts/app'].includes(path))fail('INVALID_ARGUMENT','Unsupported login operation.');
    const headers={'user-agent':'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',accept:'application/json, text/plain, */*',origin:ORIGIN,referer:`${ORIGIN}/accounts/page/login`,'content-type':'application/json','x-app-id':'1','x-terminal-type':'2','x-api-version':'1.0.31','x-device-info':'platform=websdk','x-request-id':randomUUID()};
    const cookie=this.cookieHeader('accounts.feishu.cn');if(cookie)headers.cookie=cookie;
    const csrf=[...this.cookies.values()].find(x=>x.name==='swp_csrf_token');if(csrf)headers['x-csrf-token']=csrf.value;if(this.flowKey)headers['x-flow-key']=this.flowKey;
    const requestController=new AbortController(),cancel=()=>requestController.abort(),timer=setTimeout(cancel,this.timeoutMs);
    if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true});
    let response;try{response=await this.fetchImpl(ORIGIN+path,{method:'POST',headers,body:JSON.stringify(data),redirect:'manual',signal:requestController.signal});}catch(e){if(signal?.aborted)fail('LOGIN_CANCELLED','Login was cancelled.');fail('LOGIN_REQUEST_FAILED','Could not contact Feishu login.');}finally{clearTimeout(timer);signal?.removeEventListener('abort',cancel)}
    this.absorb(response.headers);this.flowKey=response.headers.get('x-flow-key')||this.flowKey;
    if(!response.ok)throw new FeishuError('LOGIN_REQUEST_FAILED','Feishu login rejected the request.',{httpStatus:response.status});
    let body;try{body=await response.json()}catch{fail('LOGIN_INVALID_RESPONSE','Feishu returned an invalid login response.')}
    if(body?.code!==0||(body.data!=null&&typeof body.data!=='object'))fail('LOGIN_REJECTED','Feishu could not complete the login request.');
    return body.data||{};
  }
  async start(signal){await this.request('/accounts/csrf',{}, {signal});const data=await this.request('/accounts/qrlogin/init',{redirect_uri:REDIRECT},{signal});
    if(data.next_step!=='qr_login_polling'||typeof data.step_info?.token!=='string'||!/^[-\w]{8,200}$/.test(data.step_info.token)||!this.flowKey)fail('LOGIN_INVALID_RESPONSE','Feishu did not return a usable QR login.');
    return JSON.stringify({qrlogin:{token:data.step_info.token}});
  }
  async poll(signal){return this.request('/accounts/qrlogin/polling',{}, {signal})}
  async enter(info,signal){return this.request('/accounts/app',{user_id:info?.user_id,flow_type:info?.flow_type},{signal})}
}

async function readCredentials(path) {
  let file;try{file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);const st=await file.stat();
    if(!st.isFile()||typeof process.getuid!=='function'||st.uid!==process.getuid()||(st.mode&0o077)||st.size>1048576)throw Error();
    const text=await file.readFile('utf8'),data=JSON.parse(text);if(!data||typeof data!=='object'||Array.isArray(data))throw Error();return {exists:true,text,data};
  }catch(e){if(e.code==='ENOENT')return {exists:false,text:null,data:{}};fail('CREDENTIALS_UNAVAILABLE','Cannot safely read the existing credentials file.');}finally{await file?.close()}
}
async function saveCredentials(path,snapshot,cookie,user) {
  const directory=dirname(path);await mkdir(directory,{recursive:true,mode:0o700});const st=await lstat(directory);
  if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&0o077))fail('CREDENTIALS_UNAVAILABLE','The credentials directory must be private and owner-controlled.');
  const current=await readCredentials(path);if(current.exists!==snapshot.exists||(current.exists&&digest(current.text)!==digest(snapshot.text)))fail('CREDENTIALS_CHANGED','Credentials changed during login; no update was made.');
  const temporary=`${path}.${randomBytes(12).toString('hex')}.tmp`;
  try{await writeFile(temporary,JSON.stringify({...snapshot.data,cookie,accountId:user.id})+'\n',{flag:'wx',mode:0o600});await rename(temporary,path)}finally{await rm(temporary,{force:true})}
}
export async function qrLogin({credentialsFile,outputPath,expectedUserId,timeoutSeconds=180,signal,emit=()=>{},confirmAccount,session=new QrSession(),gatewayFactory=cookie=>new Gateway({cookie})}={}) {
  if(typeof process.getuid!=='function')fail('UNSUPPORTED_PLATFORM','QR login currently requires Unix file permissions.');
  if(!credentialsFile||typeof credentialsFile!=='string')fail('INVALID_ARGUMENT','A credentials file is required.');
  if(expectedUserId&&!isId(expectedUserId))fail('INVALID_ARGUMENT','Invalid expected user ID.');
  if(!Number.isInteger(timeoutSeconds)||timeoutSeconds<10||timeoutSeconds>900)fail('INVALID_ARGUMENT','Timeout must be between 10 and 900 seconds.');
  const snapshot=await readCredentials(credentialsFile);let prior=isId(snapshot.data.accountId)?snapshot.data.accountId:null;
  if(!prior&&snapshot.exists&&typeof snapshot.data.cookie==='string')try{prior=(await gatewayFactory(snapshot.data.cookie).authenticate()).id}catch{}
  if(prior&&expectedUserId&&prior!==expectedUserId)fail('ACCOUNT_MISMATCH','The expected account differs from the existing account.');
  const target=expectedUserId||prior;let tempDir,qrPath;
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeoutSeconds*1000),cancel=()=>controller.abort();
  if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true});const combined=controller.signal;
  try {
    const text=await session.start(combined), image=await QRCode.toBuffer(text,{type:'png',errorCorrectionLevel:'Q',width:400,margin:4});
    if(outputPath)qrPath=resolve(outputPath);else{tempDir=await mkdtemp(join(tmpdir(),'larkmate-login-qr-'));qrPath=join(tempDir,'qr.png');}
    try{await writeFile(qrPath,image,{flag:'wx',mode:0o600})}catch{fail('QR_WRITE_FAILED','Cannot create the QR image; choose a new writable path.')}
    emit({event:'qr',path:qrPath,mime:'image/png',timeoutSeconds});let last;
    while(!combined.aborted){let result;
      try{result=await session.poll(combined)}catch(error){if(combined.aborted)break;if(error.code==='LOGIN_REQUEST_FAILED'&&(!error.details?.httpStatus||error.details.httpStatus===504)){try{await delay(1000,undefined,{signal:combined})}catch{break}continue}throw error}
      if(result.next_step==='qr_login_polling'){
        const status=result.step_info?.status;if(status===1||status===2){if(status!==last)emit({event:status===1?'waiting':'scanned'});last=status;try{await delay(500,undefined,{signal:combined})}catch{break}continue}
        if(status===3)fail('LOGIN_CANCELLED','The scan was cancelled.');if(status===5)fail('QR_EXPIRED','The QR code expired; start a new login.');fail('LOGIN_REJECTED','Feishu could not complete QR login.');
      }
      if(result.next_step==='login_app')result=await session.enter(result.step_info,combined);
      if(result.next_step!=='enter_app')throw new FeishuError('ADDITIONAL_LOGIN_STEP','Feishu requires another login step; use the official browser login.',{step:result.next_step||'unknown'});
      const cookie=session.cookieHeader('internal-api-lark-api.feishu.cn');if(!cookie)fail('LOGIN_UNCONFIRMED','Feishu did not return a usable user session.');
      const gateway=gatewayFactory(cookie);const user=await gateway.authenticate();if(!isId(user?.id))fail('LOGIN_UNCONFIRMED','The scanned account could not be verified.');
      if(target&&target!==user.id)fail('ACCOUNT_MISMATCH','The scanned account differs from the expected account.');
      if(snapshot.exists&&!target){emit({event:'account_confirmation_required',user:{id:user.id,name:user.name||null}});if(!confirmAccount||!await confirmAccount(user,combined))fail('ACCOUNT_CONFIRMATION_REQUIRED','The scanned account was not confirmed; no credentials were changed.');}
      await saveCredentials(credentialsFile,snapshot,[...gateway.jar].map(([k,v])=>`${k}=${v}`).join('; '),user);
      emit({event:'ready',user:{id:user.id,name:user.name||null}});return {status:'ready',user:{id:user.id,name:user.name||null}};
    }
    if(signal?.aborted)fail('LOGIN_CANCELLED','Login was cancelled.');fail('LOGIN_TIMEOUT','Login was not completed before the timeout.');
  } finally {clearTimeout(timer);signal?.removeEventListener('abort',cancel);if(tempDir)await rm(tempDir,{recursive:true,force:true})}
}
