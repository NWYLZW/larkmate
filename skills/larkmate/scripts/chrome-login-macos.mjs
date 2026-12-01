#!/usr/bin/env node
// Imports only the current macOS user's Feishu Chrome cookies. Never prints credentials.
import { createDecipheriv, createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

export function decryptChromeCookie(row, key, version) {
  if (row.value) return row.value;
  const encrypted=Buffer.from(row.encrypted_value || []);
  if (!['v10','v11'].includes(encrypted.subarray(0,3).toString('ascii'))) return null;
  try {
    const cipher=createDecipheriv('aes-128-cbc',key,Buffer.alloc(16,32));
    let plain=Buffer.concat([cipher.update(encrypted.subarray(3)),cipher.final()]);
    const digest=createHash('sha256').update(row.host_key).digest();
    if(version>=24) { if(plain.length<32||!plain.subarray(0,32).equals(digest)) return null; plain=plain.subarray(32); }
    return plain.toString('utf8');
  } catch { return null; }
}
export function makeCookie(rows,key,version,now=Date.now()) {
  const epoch=BigInt(now)*1000n+11644473600000000n,jar=new Map();
  for(const row of rows) {
    if(!['.feishu.cn','internal-api-lark-api.feishu.cn'].includes(row.host_key))continue;
    let expiry;try{expiry=BigInt(row.expires_utc)}catch{continue}
    if(expiry!==0n && expiry<=epoch)continue;
    const value=decryptChromeCookie(row,key,version);
    if(!/^[!#$%&'*+.^_`|~\w-]+$/.test(row.name)||!value||/[\x00-\x20\x7f-\xff;,]/.test(value))continue;
    jar.set(row.name,value);
  }
  return [...jar].map(([name,value])=>`${name}=${value}`).join('; ');
}
function parseArgs(args) {
  let profile='Default', apply=false, expected;
  while(args.length) {const arg=args.shift();if(arg==='--help')return {help:true};
    if(arg==='--apply')apply=true;else if(arg==='--profile')profile=args.shift();else if(arg==='--expect-user-id')expected=args.shift();else throw Error('Invalid option.');}
  if(!/^(Default|Profile [1-9][0-9]*)$/.test(profile||''))throw Error('Use Default or a Chrome profile named Profile N.');
  if(apply&&!/^[1-9][0-9]{0,18}$/.test(expected||''))throw Error('Applying requires --expect-user-id with the intended numeric user ID.');
  if(!apply&&expected)throw Error('--expect-user-id requires --apply.');
  return {profile,apply,expected};
}
async function privateDirectory(path) {
  await mkdir(path,{recursive:true,mode:0o700});const st=await lstat(path);
  if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&0o077))throw Error('The LarkMate directory must be private and owned by the current user.');
}
async function main() {
  const options=parseArgs(process.argv.slice(2));
  if(options.help){console.log('Usage: node chrome-login-macos.mjs [--profile "Default|Profile N"] [--apply --expect-user-id ID]');return;}
  if(process.platform!=='darwin')throw Error('This helper supports macOS Chrome only.');
  if(['LARKMATE_BROKER','LARKMATE_BROKER_TOKEN_FILE','LARKMATE_DELEGATE_OWNER','LARKMATE_DELEGATE_LAUNCHER','LARKMATE_COOKIE'].some(key=>process.env[key]))throw Error('Use direct mode without a broker, delegate, or LARKMATE_COOKIE to refresh this account.');
  let sqlite;try{sqlite=await import('node:sqlite')}catch{throw Error('This helper needs Node.js with node:sqlite support.');}
  const root=join(homedir(),'Library/Application Support/Google/Chrome',options.profile);
  let dbPath;for(const path of [join(root,'Cookies'),join(root,'Network','Cookies')]) {try{if((await lstat(path)).isFile()){dbPath=path;break}}catch{}}
  if(!dbPath)throw Error('Chrome cookie database was not found for that profile.');
  let secret;try{secret=execFileSync('security',['find-generic-password','-w','-s','Chrome Safe Storage'],{encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:10000}).trim()}catch{throw Error('Chrome Keychain access was unavailable or denied.');}
  if(!secret)throw Error('Chrome Keychain access was unavailable or denied.');
  const key=pbkdf2Sync(secret,'saltysalt',1003,16,'sha1');let db,rows,version;
  try {db=new sqlite.DatabaseSync(dbPath,{readOnly:true});version=Number(db.prepare("SELECT value FROM meta WHERE key='version'").get()?.value||0);
    rows=db.prepare("SELECT host_key,name,value,encrypted_value,CAST(expires_utc AS TEXT) AS expires_utc FROM cookies WHERE host_key IN ('.feishu.cn','internal-api-lark-api.feishu.cn') ORDER BY length(host_key)").all();
  }catch{throw Error('Cannot read the selected Chrome cookie database.');}finally{db?.close()}
  const cookie=makeCookie(rows,key,version);if(!cookie)throw Error('No usable Feishu cookies were found in that Chrome profile.');
  const dir=await mkdtemp(join(tmpdir(),'larkmate-auth-check-'));let result;
  try {
    const candidate=join(dir,'credentials.json');await writeFile(candidate,JSON.stringify({cookie}),{mode:0o600,flag:'wx'});
    try {const out=execFileSync('larkmate',['--credentials-file',candidate,'status'],{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:30000});result=JSON.parse(out)}
    catch{throw Error('Chrome login could not be validated by LarkMate. Sign in on the selected profile and try again.');}
    const user=result?.user;if(!result?.ok||result?.status!=='ready'||!/^\d+$/.test(user?.id||''))throw Error('LarkMate returned an invalid account identity.');
    if(options.apply){
      if(user.id!==options.expected)throw Error('The Chrome account does not match the expected user ID; no credentials were changed.');
      const base=process.env.LARKMATE_HOME||join(homedir(),'.larkmate');await privateDirectory(base);const path=join(base,'credentials.json');let original={};
      try{const st=await lstat(path);if(!st.isFile()||st.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&0o077))throw Error('unsafe');original=JSON.parse(await readFile(path,'utf8'));if(!original||typeof original!=='object'||Array.isArray(original))throw Error('unsafe')}
      catch(e){if(e.code!=='ENOENT')throw Error('Existing credentials are not a private, owned JSON file; no changes were made.');}
      const next=join(base,`.credentials-${randomBytes(12).toString('hex')}`);
      try{await writeFile(next,JSON.stringify({...original,cookie,accountId:user.id})+'\n',{mode:0o600,flag:'wx'});await chmod(next,0o600);await rename(next,path)}finally{await rm(next,{force:true})}
    }
    console.log(JSON.stringify({ok:true,status:options.apply?'updated':'verified',user:{id:user.id,name:user.name||null}}));
  } finally {await rm(dir,{recursive:true,force:true})}
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===realpathSync(process.argv[1]))main().catch(error=>{console.error(JSON.stringify({ok:false,error:error.message}));process.exitCode=1});
