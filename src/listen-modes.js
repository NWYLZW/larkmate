import http from 'node:http';
import { Writable } from 'node:stream';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open, lstat, realpath, chmod, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { FeishuError } from './errors.js';
import { compileFilter, filterMatches, filterNeeds, queryFilter } from './listen-filter.js';
import { loadAccessPolicy, lookupAccessKey, requestKey, eventAllowed, chatAllowed } from './access-policy.js';

const obj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const only = (x, fields) => obj(x) && Object.keys(x).every(k => fields.includes(k));
const invalid = message => { throw new FeishuError('LISTEN_CONFIG_INVALID', message); };
function stringArray(value, label, max = Infinity) {
  if (!Array.isArray(value) || value.length > max || value.some(x => typeof x !== 'string' || Buffer.byteLength(x)>4096)) invalid(`Invalid ${label}.`);
  return value;
}
function script(value, label) {
  if (!only(value,['path','args','timeoutSeconds']) || typeof value.path !== 'string' || !isAbsolute(value.path) || value.path.includes('\0')) invalid(`Invalid ${label}.`);
  const args = value.args === undefined ? [] : stringArray(value.args, `${label} arguments`);
  const timeoutSeconds = value.timeoutSeconds ?? 30;
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 600) invalid(`Invalid ${label} timeout.`);
  return {path:value.path,args,timeoutSeconds};
}
export function parseListenRules(raw) {
  if (!only(raw,['version','rules']) || raw.version!==1 || !Array.isArray(raw.rules) || !raw.rules.length) invalid('Use version 1 and at least one rule.');
  const names=new Set(), chats=new Set(); let allChats=false;
  const rules=raw.rules.map(r=>{
    if (!obj(r) || typeof r.name!=='string' || !r.name.trim() || r.name.length>100 || names.has(r.name)) invalid('Invalid or duplicate rule name.');
    names.add(r.name);
    const {name,filter,run,...rawFilter}=r;
    let predicate;try{predicate=compileFilter(rawFilter)}catch(e){invalid(e.message)}
    if (!predicate.chatIds.length || predicate.chatNames.length || predicate.chatRegex.length) allChats=true;
    for(const id of predicate.chatIds)chats.add(id);
    return {name,predicate,needs:filterNeeds(predicate),filter:filter===undefined?null:script(filter,'filter'),run:script(run,'run')};
  });
  return {rules,chatIds:allChats?[]:[...chats],allChats};
}
export async function loadListenRules(path) {
  let f;
  try { f=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW); const st=await f.stat();
    if(!st.isFile()||![0,process.getuid?.()].includes(st.uid)||(st.mode&0o022)) throw new Error();
    const input=await f.readFile('utf8');return parseListenRules(JSON.parse(input));
  } catch(e) { if(e instanceof FeishuError)throw e;throw new FeishuError('LISTEN_CONFIG_INVALID','Cannot read a protected rules file.'); }
  finally { await f?.close(); }
}
export function parseSubscriptionFilter(requestUrl, selfId) {
  if (typeof requestUrl !== 'string') throw new FeishuError('INVALID_FILTER', 'Invalid subscription URL.');
  let url;
  try { url = new URL(requestUrl, 'http://localhost'); } catch { throw new FeishuError('INVALID_FILTER', 'Invalid subscription URL.'); }
  if (url.pathname !== '/events') throw new FeishuError('NOT_FOUND', 'Unknown endpoint.');
  const filter=compileFilter(queryFilter(url.searchParams),selfId);
  if(filterNeeds(filter).self&&!selfId)throw new FeishuError('INVALID_FILTER','The current user is unavailable.');
  return filter;
}

function subscriptionMatches(filter,event,selfId) {
  if(!event || typeof event!=='object') return false;
  // Gap/control events remain visible when their scope may affect the subscriber.
  if(event.kind!=='message') return !event.chatId || !filter.chatIds.length || filter.chatNames.length || filter.chatRegex.length || filter.anyOf.length || filter.allOf.length || filter.not || filter.chatIds.includes(event.chatId);
  return filterMatches(filter,event,selfId);
}
function runScript(config,event) {
  return new Promise(resolve=>{
    let child, settled=false, timer;
    const done=(result)=>{if(settled)return;settled=true;clearTimeout(timer);resolve(result)};
    try { child=spawn(config.path,config.args,{shell:false,stdio:['pipe','ignore','ignore'],env:{PATH:process.env.PATH||'/usr/bin:/bin',HOME:process.env.HOME||'',LANG:process.env.LANG||'C.UTF-8'}}); }
    catch {return done({ok:false,reason:'spawn_failed'});}
    timer=setTimeout(()=>{child.kill('SIGKILL');done({ok:false,reason:'timeout'})},config.timeoutSeconds*1000);
    child.on('error',()=>done({ok:false,reason:'spawn_failed'}));
    child.on('close',code=>done({ok:code===0,code}));
    child.stdin.on('error',()=>{});child.stdin.end(`${JSON.stringify(event)}\n`);
  });
}
export function createRuleOutput({rules,selfId,resolveNames,log=process.stderr}) {
  return new Writable({write(chunk,_encoding,callback){(async()=>{
    let event=JSON.parse(chunk.toString());
    if(event.kind!=='message'){log.write(`${JSON.stringify(event)}\n`);return;}
    const needs={chat:rules.some(r=>r.needs.chat),sender:rules.some(r=>r.needs.sender)};
    if(needs.chat||needs.sender) { let names={};try{names=await resolveNames?.(event,needs)||{}}catch{}event={...event,...names}; }
    for(const rule of rules){
      const matched=filterMatches(rule.predicate,event,selfId);
      if(matched===null){log.write(`${JSON.stringify({kind:'gap',chatId:event.chatId,reason:rule.needs.text&&event.textIncomplete?'filter_input_unavailable':'name_unavailable',rule:rule.name})}\n`);continue;}
      if(!matched)continue;
      if(rule.filter){const result=await runScript(rule.filter,event);if(!result.ok){if(result.code!==1)log.write(`${JSON.stringify({kind:'filter_error',rule:rule.name,reason:result.reason||'exit',code:result.code})}\n`);continue;}}
      const result=await runScript(rule.run,event);if(!result.ok)log.write(`${JSON.stringify({kind:'script_error',rule:rule.name,reason:result.reason||'exit',code:result.code})}\n`);
    }
  })().then(()=>callback(),callback)}});
}

// Exposes the configured event stream, protected by the socket and parent directory permissions.
export async function startListenService(socketPath, {selfId,resolveNames,policyPath,socketMode=0o600,credentialsFile=null,defaultCredentialsFile=null,onStart,onIdle}={}) {
  if(typeof socketPath!=='string'||!isAbsolute(socketPath)||socketPath.endsWith('/'))throw new FeishuError('INVALID_ARGUMENT','Use an absolute socket path.');
  if(![0o600,0o660].includes(socketMode)||(socketMode!==0o600&&!policyPath))throw new FeishuError('INVALID_ARGUMENT','A shared socket requires an API key policy.');
  if(policyPath)await loadAccessPolicy(policyPath);
  let parent;try{parent=await realpath(dirname(socketPath));}catch{throw new FeishuError('LISTEN_SOCKET_INVALID','The socket directory must exist.');}
  const st=await lstat(parent);if(!st.isDirectory()||st.uid!==process.getuid?.()||(st.mode&0o022))throw new FeishuError('LISTEN_SOCKET_INVALID','The socket directory must be owned by the user and not writable by others.');
  const path=join(parent,socketPath.slice(socketPath.lastIndexOf('/')+1));
  try{await lstat(path);throw new FeishuError('LISTEN_SOCKET_EXISTS','The socket path already exists.');}catch(e){if(e.code!=='ENOENT')throw e;}
  const clients=new Map();let starting=null,pending=0,closing=false;
  const idle=()=>{if(!closing&&onStart&&starting&&pending===0&&clients.size===0){starting=null;selfId=undefined;resolveNames=undefined;onIdle?.();}};
  const activate=async()=>{
    if(!onStart)return;
    starting ||= Promise.resolve().then(onStart).then(runtime=>{selfId=runtime.selfId;resolveNames=runtime.resolveNames;});
    try{await starting}catch(error){starting=null;throw error;}
  };
  const server=http.createServer(async(req,res)=>{
    if(!['GET','POST'].includes(req.method)){res.writeHead(404);res.end();return;}
    if((req.method==='GET'&&!/^\/events(?:\?|$)/.test(req.url))||(req.method==='POST'&&req.url!=='/events')){res.writeHead(404);res.end();return;}
    let keyHash=null;
    if(policyPath){
      try{const key=lookupAccessKey(await loadAccessPolicy(policyPath),requestKey(req));if(!key)throw new FeishuError('API_KEY_INVALID','A valid API key is required.');if(!key.events||(key.credentialsFile??defaultCredentialsFile)!==credentialsFile){res.writeHead(403);res.end();return;}keyHash=key.sha256;}
      catch(error){const status=error.code==='API_KEY_INVALID'?401:503;res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify({ok:false,error:{code:status===401?'API_KEY_INVALID':'ACCESS_POLICY_UNAVAILABLE',message:status===401?'A valid API key is required.':'The API key access policy is unavailable.'}}));return;}
    }
    let filter;pending++;
    try {
      await activate();
      if(closing||req.destroyed||res.destroyed) return;
      if(policyPath){const key=lookupAccessKey(await loadAccessPolicy(policyPath),keyHash,{hashed:true});if(!key?.events||(key.credentialsFile??defaultCredentialsFile)!==credentialsFile)throw new FeishuError('POLICY_DENIED','Subscription permission has been revoked.');}
      if(req.method==='GET') filter=parseSubscriptionFilter(req.url,selfId);
      else {
        if(req.url!=='/events')throw new FeishuError('NOT_FOUND','Unknown endpoint.');
        if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||''))throw new FeishuError('INVALID_FILTER','Use application/json.');
        req.setEncoding('utf8');let data='';for await(const chunk of req)data+=chunk;
        let body;try{body=JSON.parse(data)}catch{throw new FeishuError('INVALID_FILTER','Invalid JSON filter.')}
        filter=compileFilter(body,selfId);
        if(filterNeeds(filter).self&&!selfId)throw new FeishuError('INVALID_FILTER','The current user is unavailable.');
      }
      const needs=filterNeeds(filter);
      if((needs.chat||needs.sender)&&typeof resolveNames!=='function')throw new FeishuError('INVALID_FILTER','Name lookup is unavailable.');
      res.writeHead(200,{'content-type':'application/x-ndjson','cache-control':'no-store','x-content-type-options':'nosniff'});clients.set(res,{filter,needs:filterNeeds(filter),keyHash});res.on('close',()=>{clients.delete(res);idle();});res.flushHeaders();
    }
    catch(error) { if(!res.destroyed){const status=error.code==='NOT_FOUND'?404:error.code==='POLICY_DENIED'?403:error.code==='INVALID_FILTER'?400:503;res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify({ok:false,error:{code:error.code||'LISTEN_UNAVAILABLE',message:error instanceof FeishuError?error.message:'Cannot start the listener.'}}));} }
    finally {pending--;idle();}
  });
  const oldMask=process.umask(0o077);
  try { await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(path,resolve)}); } finally { process.umask(oldMask); }
  await chmod(path,socketMode);const inode=(await lstat(path)).ino;
  let checking=false;
  const timer=policyPath&&onStart?setInterval(async()=>{
    if(checking||!clients.size)return;checking=true;
    try{const policy=await loadAccessPolicy(policyPath);for(const [client,entry] of clients){const key=lookupAccessKey(policy,entry.keyHash,{hashed:true});if(!key?.events||(key.credentialsFile??defaultCredentialsFile)!==credentialsFile)client.destroy();}}
    catch{for(const client of clients.keys())client.destroy();}
    finally{checking=false;}
  },1000):null;
  timer?.unref();
  const output=new Writable({write(chunk,_encoding,callback){(async()=>{
    let event;try{event=JSON.parse(chunk.toString())}catch{throw new FeishuError('INVALID_RESPONSE','Invalid listener event.')}
    let policy=null;if(policyPath){try{policy=await loadAccessPolicy(policyPath)}catch{for(const client of clients.keys())client.destroy();return;}}
    const snapshot=[];
    for(const [client,entry] of clients){
      if(policyPath){const key=lookupAccessKey(policy,entry.keyHash,{hashed:true});if(!key?.events||(key.credentialsFile??defaultCredentialsFile)!==credentialsFile){client.destroy();continue;}
        if(event.kind==='message'&&!eventAllowed(key.events,event))continue;
        if(event.kind==='gap'&&event.chatId&&!chatAllowed(key.events,event.chatId))continue;
        if(!['message','gap'].includes(event.kind))continue;
      }
      snapshot.push([client,entry]);
    }
    const deliver=(client,filter,value)=>{
      if(!clients.has(client))return;
      if(client.writableLength>1024*1024){client.destroy();return;}
      const matched=subscriptionMatches(filter,value,selfId);
      if(matched===null)client.write(`${JSON.stringify({kind:'gap',chatId:value.chatId,reason:filterNeeds(filter).text&&value.textIncomplete?'filter_input_unavailable':'name_unavailable'})}\n`);
      else if(matched)client.write(`${JSON.stringify(policyPath&&value.kind==='gap'?{kind:'gap',reason:value.reason}:value)}\n`);
    };
    // Resolve names only when an existing subscriber cannot decide from IDs and other fields.
    const deferred=[];
    for(const [client,entry] of snapshot){
      const {filter,needs:n}=entry;
      if(event.kind==='message'&&(n.chat||n.sender)&&subscriptionMatches(filter,event,selfId)===null)deferred.push([client,entry]);
      else deliver(client,filter,event);
    }
    const needs={chat:false,sender:false};for(const [, {needs:n}] of deferred){needs.chat ||= n.chat;needs.sender ||= n.sender;}
    if(needs.chat||needs.sender){let names={};try{names=await resolveNames?.(event,needs)||{}}catch{}event={...event,...names};}
    if(policyPath&&deferred.length){try{policy=await loadAccessPolicy(policyPath)}catch{for(const [client] of deferred)client.destroy();return;}}
    for(const [client,{filter,keyHash}] of deferred){if(policyPath){const key=lookupAccessKey(policy,keyHash,{hashed:true});if(!key?.events||(key.credentialsFile??defaultCredentialsFile)!==credentialsFile){client.destroy();continue;}if(!eventAllowed(key.events,event))continue;}deliver(client,filter,event);}
  })().then(()=>callback(),callback)}});
  return {path,output,async close(){closing=true;clearInterval(timer);for(const c of clients.keys())c.destroy();if(starting)onIdle?.();starting=null;await new Promise(resolve=>server.close(resolve));try{const now=await lstat(path);if(now.ino===inode&&now.isSocket())await unlink(path);}catch(e){if(e.code!=='ENOENT')throw e;}}};
}
