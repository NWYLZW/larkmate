import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { apiCommands, createBrokerHandler } from './agent-broker.js';
import { loadAccessPolicy, lookupAccessKey, requestKey } from './access-policy.js';
import { FeishuError } from './errors.js';

async function tlsOptions(certPath,keyPath) {
  if(!isAbsolute(certPath||'')||!isAbsolute(keyPath||''))throw new FeishuError('TLS_CONFIG_INVALID','Use absolute paths for both TLS certificate and key.');
  let keyFile;
  try{keyFile=await open(keyPath,constants.O_RDONLY|constants.O_NOFOLLOW);const st=await keyFile.stat();if(!st.isFile()||![0,process.getuid?.()].includes(st.uid)||(st.mode&0o077))throw new Error();
    const [key,cert]=await Promise.all([keyFile.readFile(),readFile(certPath)]);return {key,cert};
  }catch{throw new FeishuError('TLS_CONFIG_INVALID','Cannot read the protected TLS key and certificate.');}finally{await keyFile?.close()}
}
export async function startApiService({host='127.0.0.1',port=0,policyPath,getServices,tlsCert,tlsKey}={}) {
  if((host!=='localhost'&&!isIP(host))||!Number.isInteger(port)||port<0||port>65535||typeof getServices!=='function')throw new FeishuError('INVALID_ARGUMENT','Invalid API service address.');
  if(!!tlsCert!==!!tlsKey)throw new FeishuError('TLS_CONFIG_INVALID','Specify both TLS certificate and key.');
  const loopback=host==='localhost'||host==='127.0.0.1'||host==='::1';
  if(!loopback&&!tlsCert)throw new FeishuError('TLS_REQUIRED','TLS is required for non-loopback API addresses.');
  await loadAccessPolicy(policyPath);
  const tls=tlsCert?await tlsOptions(tlsCert,tlsKey):null;let transfers=0;
  const handler=async(req,res)=>{
    const answer=(status,code,message)=>{if(!res.headersSent)res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify({ok:false,error:{code,message}}));};
    let key,token;
    try{token=requestKey(req);key=lookupAccessKey(await loadAccessPolicy(policyPath),token);if(!key)throw new FeishuError('API_KEY_INVALID','A valid API key is required.');}
    catch(error){if(error.code==='API_KEY_INVALID')return answer(401,'API_KEY_INVALID','A valid API key is required.');return answer(503,'ACCESS_POLICY_UNAVAILABLE','The API key access policy is unavailable.');}
    if(!key.api)return answer(403,'POLICY_DENIED','This API key cannot call API operations.');
    if(req.method==='GET'&&req.url==='/v1/commands'){
      res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});
      res.end(JSON.stringify({ok:true,items:apiCommands().filter(item=>key.api.allow.includes(item.command))}));return;
    }
    if(req.url==='/v1/file'&&transfers>=2)return answer(429,'API_BUSY','Too many file transfers.');
    const file=req.url==='/v1/file';if(file)transfers++;
    try{req.headers.authorization=`Bearer ${token}`;await createBrokerHandler({policy:key.api,token,getServices:()=>getServices(key.credentialsFile)})(req,res);}
    catch{if(!res.headersSent)answer(500,'API_ERROR','The API request failed.');else res.destroy();}
    finally{if(file)transfers--;}
  };
  const server=tls?https.createServer(tls,handler):http.createServer(handler);
  try{await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,resolve)})}catch{throw new FeishuError('API_LISTEN_FAILED','Cannot start the API service.');}
  const address=server.address();
  return {host,port:address.port,tls:!!tls,async close(){server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));}};
}
