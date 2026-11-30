import { open } from 'node:fs/promises';
import { FeishuError, requireInt64Id } from './errors.js';
import { uploadFile } from './upload.js';
import { shortId } from './gateway.js';

const VERSION = '8.5.0';
const validKey = key => typeof key === 'string' && /^[\w.-]{1,200}$/.test(key);
function invalid() { throw new FeishuError('INVALID_ARGUMENT', 'A valid sticker ID or key is required.'); }
function mimeInfo(head) {
  if (head.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) return { mime:'image/png', extension:'png' };
  if (head.length>=3 && head[0]===0xff && head[1]===0xd8 && head[2]===0xff) return { mime:'image/jpeg', extension:'jpg' };
  if (head.length>=6 && ['GIF87a','GIF89a'].includes(head.subarray(0,6).toString('ascii'))) return { mime:'image/gif', extension:'gif' };
  if (head.length>=12 && head.subarray(0,4).toString('ascii')==='RIFF' && head.subarray(8,12).toString('ascii')==='WEBP') return { mime:'image/webp', extension:'webp' };
  return { mime:'application/octet-stream', extension:'bin' };
}
export class Stickers {
  constructor(gateway) { this.gateway=gateway; }
  async rawList() {
    const response=await this.gateway.call(103,'PullStickersRequest',{position:0,count:50},{version:VERSION,operation:'stickers-list'});
    if (!Object.hasOwn(response.packet, 'payload') || response.packet.payload == null) throw new FeishuError('INVALID_RESPONSE','No sticker collection was returned.');
    try { const data=this.gateway.decode('PullStickersResponse',response.packet.payload); return { stickers:data.stickers || [],updateTime:Object.hasOwn(data,'updateTime')?String(data.updateTime):null }; }
    catch { throw new FeishuError('INVALID_RESPONSE','The sticker collection was unreadable.'); }
  }
  async list() {
    const result=await this.rawList();
    return {items:result.stickers.map((s,index)=>({index:index+1,id:s.stickerId || null,key:s.key || null,position:Object.hasOwn(s,'position')?s.position:null,
      mode:s.mode || null,name:s.summary?.i18nTitles?.['zh-CN'] || s.summary?.title || null,width:s.image?.origin?.width || null,height:s.image?.origin?.height || null,
      previewUrl:validKey(s.key)?`https://s3-imfile.feishucdn.com/static-resource/v1/${encodeURIComponent(s.key)}~?image_size=default-small&format=default-small&sticker_format=.webp`:null})),updateTime:result.updateTime};
  }
  async find(id) {
    if (!validKey(id)) invalid();
    const {stickers}=await this.rawList(); const matches=stickers.filter(s=>s.stickerId===id || s.key===id);
    if (matches.length!==1) throw new FeishuError(matches.length?'AMBIGUOUS':'NOT_FOUND',matches.length?'Multiple stickers matched; use their IDs.':'Sticker not found in the current account collection.');
    if (!validKey(matches[0].key)) throw new FeishuError('INVALID_RESPONSE','Sticker resource key was unavailable.');
    return matches[0];
  }
  async send({chatId,stickerId}) {
    requireInt64Id(chatId,'chat ID'); const s=await this.find(stickerId); const cid=shortId();
    const response=await this.gateway.call(5,'PutMessageRequest',{type:10,chatId,cid,isNotified:true,version:1,content:{fileKey:s.key,...(s.stickerId?{stickerId:s.stickerId}:{}),...(s.stickerSetId?{stickerSetId:s.stickerSetId}:{})}},
      {version:VERSION,mutating:true,operation:'sticker-send'});
    let messageId=null;try{if(response.packet.payload?.length){const m=this.gateway.decode('PutMessageResponse',response.packet.payload).message;if(m?.id&&!String(m.id).startsWith('-')&&(!m.chatId||m.chatId===chatId))messageId=String(m.id)}}catch{}
    return {status:messageId?'accepted':'submitted_unconfirmed',chatId,stickerId:s.stickerId||null,messageId,cid,requestId:response.requestId};
  }
  async add({key}) {
    if(!validKey(key)) invalid(); return this.addRequest({stickers:[{key}],addType:1});
  }
  async addFile({path}) {
    const image=await uploadFile(this.gateway,path,{image:true});
    return this.addRequest({imageKeys:[image.key],addType:2});
  }
  async addRequest(body) {
    const response=await this.gateway.call(100,'PutStickersRequest',body,{version:VERSION,mutating:true,operation:'sticker-add'});
    if(!response.packet.payload?.length)return {status:'submitted_unconfirmed',requestId:response.requestId};
    let data;try{data=this.gateway.decode('PutStickersResponse',response.packet.payload)}catch{return {status:'submitted_unconfirmed',requestId:response.requestId}}
    if(data.dupStickers?.length)return {status:'duplicate',requestId:response.requestId};
    const added=data.stickers?.[0];
    return {status:added?.stickerId?'accepted':'submitted_unconfirmed',stickerId:added?.stickerId || null,requestId:response.requestId};
  }
  async remove({stickerId}) {
    const s=await this.find(stickerId);
    const response=await this.gateway.call(101,'DeleteStickersRequest',{stickers:[s]},{version:VERSION,mutating:true,operation:'sticker-remove'});
    try {const after=await this.rawList();if(!after.stickers.some(x=>x.stickerId===s.stickerId && x.key===s.key))return {status:'removed',stickerId:s.stickerId||null,requestId:response.requestId};}catch{}
    return {status:'submitted_unconfirmed',stickerId:s.stickerId||null,requestId:response.requestId};
  }
  async move({stickerId,position}) {
    if (!validKey(stickerId)) invalid();
    if (!Number.isSafeInteger(position) || position < 1) throw new FeishuError('INVALID_ARGUMENT','Position must be a positive integer.');
    const before=await this.rawList(), items=before.stickers;
    if (position>items.length) throw new FeishuError('INVALID_ARGUMENT','Position exceeds the sticker collection size.');
    const matches=items.filter(s=>s.stickerId===stickerId||s.key===stickerId);
    if(matches.length!==1)throw new FeishuError(matches.length?'AMBIGUOUS':'NOT_FOUND',matches.length?'Multiple stickers matched; use their IDs.':'Sticker not found in the current account collection.');
    const ids=items.map(s=>s.stickerId);
    if(ids.some(id=>!validKey(id))||new Set(ids).size!==ids.length)throw new FeishuError('INVALID_RESPONSE','The collection does not have unique sticker IDs; refusing to reorder.');
    if(items.some((s,i)=>!Object.hasOwn(s,'position')||!Number.isInteger(s.position)||s.position<0||(i>0&&items[i-1].position<=s.position))||items.at(-1).position!==0)throw new FeishuError('INVALID_RESPONSE','The complete sticker order could not be established; refusing to reorder.');
    const from=items.indexOf(matches[0]);
    if(from===position-1)return {status:'unchanged',stickerId:matches[0].stickerId,from:from+1,position,total:items.length};
    const desired=[...items];desired.splice(from,1);desired.splice(position-1,0,matches[0]);
    const current=await this.rawList();
    if(JSON.stringify(current.stickers.map(s=>s.stickerId))!==JSON.stringify(ids)||(before.updateTime!==null&&current.updateTime!==before.updateTime))throw new FeishuError('STICKERS_CHANGED','The sticker collection changed; list it again before reordering.');
    // The legacy gateway requires contiguous descending positions and returns the reverse of the submitted order.
    const stickers=[...desired].reverse().map((s,i)=>({...s,position:desired.length-1-i}));
    const response=await this.gateway.call(102,'PatchStickersRequest',{stickers},{version:VERSION,mutating:true,operation:'sticker-move'});
    try {const after=await this.rawList();if(JSON.stringify(after.stickers.map(s=>s.stickerId))===JSON.stringify(desired.map(s=>s.stickerId)))return {status:'moved',stickerId:matches[0].stickerId,from:from+1,position,total:items.length,requestId:response.requestId};}catch{}
    return {status:'submitted_unconfirmed',stickerId:matches[0].stickerId,from:from+1,position,total:items.length,requestId:response.requestId};
  }
  async download({stickerId,output,maxBytes=100*1024*1024}) {
    if(typeof output!=='string'||!output.trim())throw new FeishuError('INVALID_ARGUMENT','An output path is required.');
    if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>100*1024*1024)throw new FeishuError('INVALID_ARGUMENT','Invalid download size limit.');
    const s=await this.find(stickerId);
    const url=`https://s3-imfile.feishucdn.com/static-resource/v1/${encodeURIComponent(s.key)}~`;
    let response;try{response=await this.gateway.fetchImpl(url,{redirect:'manual',headers:{accept:'*/*'},signal:AbortSignal.timeout(this.gateway.timeoutMs)});}catch{throw new FeishuError('DOWNLOAD_FAILED','Could not retrieve the sticker.');}
    if(response.status!==200||!response.body){try{await response.body?.cancel()}catch{}throw new FeishuError('DOWNLOAD_FAILED','Feishu did not return the sticker.',{httpStatus:response.status});}
    let handle;try{handle=await open(output,'wx',0o600)}catch(e){try{await response.body.cancel()}catch{}throw new FeishuError('DOWNLOAD_WRITE_FAILED',e.code==='EEXIST'?'Output file already exists; choose a new path.':'Could not create the output file.')}
    let bytes=0,head=Buffer.alloc(0);
    try {for await(const chunk of response.body){bytes+=chunk.length;if(bytes>maxBytes)throw new FeishuError('FILE_TOO_LARGE','The download exceeds the configured file limit.');if(head.length<12)head=Buffer.concat([head,Buffer.from(chunk).subarray(0,12-head.length)]);await handle.writeFile(chunk)}
      const length=response.headers.get('content-length'),encoding=response.headers.get('content-encoding');
      if(!bytes || (length&&(!encoding||encoding==='identity')&&/^\d+$/.test(length)&&BigInt(bytes)!==BigInt(length)))throw Error('incomplete');
      return {output,bytes,stickerId:s.stickerId||null,...mimeInfo(head)};
    }catch(error){if(error instanceof FeishuError)throw error;throw new FeishuError('DOWNLOAD_INCOMPLETE','Sticker download is incomplete.',{output,bytes})}finally{await handle.close()}
  }
}
