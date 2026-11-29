import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { isAbsolute, normalize } from 'node:path';
import { FeishuError, requireInt64Id } from './errors.js';
import { parsePolicy } from './agent-broker.js';

const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const only=(x,keys)=>object(x)&&Object.keys(x).every(k=>keys.includes(k));
const invalid=()=>{throw new FeishuError('ACCESS_POLICY_INVALID','Invalid API key access policy.');};
const ids=(value)=>{if(!Array.isArray(value)||!value.length)invalid();for(const id of value)try{requireInt64Id(id,'ID')}catch{invalid()}return [...new Set(value)];};
function eventGrant(raw) {
  if(!only(raw,['allChats','chatIds','senderIds','types']))invalid();
  if(raw.allChats!==undefined&&typeof raw.allChats!=='boolean')invalid();
  if(raw.allChats===true&&raw.chatIds!==undefined)invalid();
  if(raw.allChats!==true&&raw.chatIds===undefined)invalid();
  const chatIds=raw.allChats===true?null:ids(raw.chatIds),senderIds=raw.senderIds===undefined?null:ids(raw.senderIds);
  let types=null;if(raw.types!==undefined){if(!Array.isArray(raw.types)||!raw.types.length||raw.types.some(x=>!Number.isInteger(x)||x<0||x>2147483647))invalid();types=[...new Set(raw.types)];}
  return Object.freeze({chatIds:chatIds&&new Set(chatIds),senderIds:senderIds&&new Set(senderIds),types:types&&new Set(types)});
}
export function parseAccessPolicy(raw) {
  if(!only(raw,['version','keys'])||raw.version!==1||!Array.isArray(raw.keys))invalid();
  const idsSeen=new Set(),hashes=new Set(),keys=[];
  for(const entry of raw.keys){
    if(!only(entry,['name','sha256','credentialsFile','api','events'])||typeof entry.name!=='string'||!entry.name.trim()||entry.name.length>100||idsSeen.has(entry.name)||typeof entry.sha256!=='string'||!/^[a-f0-9]{64}$/.test(entry.sha256)||hashes.has(entry.sha256))invalid();
    if(entry.credentialsFile!==undefined&&(typeof entry.credentialsFile!=='string'||!isAbsolute(entry.credentialsFile)||entry.credentialsFile.includes('\0')))invalid();
    if(entry.api===undefined&&entry.events===undefined)invalid();
    let api=null;if(entry.api!==undefined){try{api=parsePolicy(entry.api)}catch{invalid()}}
    let events=null;if(entry.events!==undefined){if(!Array.isArray(entry.events)||!entry.events.length)invalid();events=entry.events.map(eventGrant)}
    idsSeen.add(entry.name);hashes.add(entry.sha256);keys.push(Object.freeze({name:entry.name,sha256:entry.sha256,credentialsFile:entry.credentialsFile===undefined?null:normalize(entry.credentialsFile),api,events}));
  }
  return Object.freeze({keys:Object.freeze(keys)});
}
export async function loadAccessPolicy(path) {
  if(typeof path!=='string'||!isAbsolute(path))invalid();let file;
  try{file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);const st=await file.stat();if(!st.isFile()||![0,process.getuid?.()].includes(st.uid)||(st.mode&0o022))throw new Error();return parseAccessPolicy(JSON.parse(await file.readFile('utf8')))}
  catch(error){if(error instanceof FeishuError)throw error;throw new FeishuError('ACCESS_POLICY_UNAVAILABLE','Cannot read the protected API key access policy.');}finally{await file?.close()}
}
export async function createApiKey(path) {
  if(typeof path!=='string'||!isAbsolute(path))throw new FeishuError('INVALID_ARGUMENT','The API key output path must be absolute.');
  const key=randomBytes(32).toString('base64url');
  try{await writeFile(path,`${key}\n`,{mode:0o600,flag:'wx'})}catch(error){throw new FeishuError('API_KEY_WRITE_FAILED',error.code==='EEXIST'?'Key file already exists.':'Cannot create the key file.')}
  return {output:path,sha256:createHash('sha256').update(key).digest('hex')};
}
export function requestKey(req) {
  const auth=[],api=[];for(let i=0;i<req.rawHeaders.length;i+=2){const name=req.rawHeaders[i].toLowerCase();if(name==='authorization')auth.push(req.rawHeaders[i+1]);if(name==='x-api-key')api.push(req.rawHeaders[i+1]);}
  if(auth.length+api.length!==1)throw new FeishuError('API_KEY_INVALID','A valid API key is required.');
  const token=api.length?api[0]:/^Bearer ([\x21-\x7e]+)$/i.exec(auth[0]||'')?.[1];
  if(typeof token!=='string'||token.length<16||token.length>512||!/^[\x21-\x7e]+$/.test(token))throw new FeishuError('API_KEY_INVALID','A valid API key is required.');
  return token;
}
export function lookupAccessKey(policy, tokenOrHash, {hashed=false}={}) {
  const digest=hashed?tokenOrHash:createHash('sha256').update(tokenOrHash).digest('hex');
  if(typeof digest!=='string'||!/^[a-f0-9]{64}$/.test(digest))return null;
  const input=Buffer.from(digest,'hex');let match=null;
  for(const key of policy.keys)if(timingSafeEqual(input,Buffer.from(key.sha256,'hex')))match=key;
  return match;
}
export function eventAllowed(grants,event) {
  if(!grants||event?.kind!=='message'||typeof event.chatId!=='string')return false;
  return grants.some(g=>(!g.chatIds||g.chatIds.has(event.chatId))&&(!g.senderIds||g.senderIds.has(event.senderId))&&(!g.types||g.types.has(event.type)));
}
export function chatAllowed(grants,chatId) {return !!grants?.some(g=>!g.chatIds||g.chatIds.has(chatId));}
