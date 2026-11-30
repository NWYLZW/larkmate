import { RE2JS } from 're2js';
import { FeishuError, requireInt64Id } from './errors.js';

const fields = new Set(['chatIds','chatNames','chatRegex','senderIds','senderNames','senderRegex','types','contains','excludeContains','textRegex','excludeTextRegex','excludeSelf','anyOf','allOf','not']);
const arrays = ['chatIds','chatNames','chatRegex','senderIds','senderNames','senderRegex','types','contains','excludeContains','textRegex','excludeTextRegex'];
const regexFields = new Set(['chatRegex','senderRegex','textRegex','excludeTextRegex']);
const aliases = {chat:'chatIds',chatName:'chatNames',sender:'senderIds',senderName:'senderNames',type:'types'};
const fail = message => { throw new FeishuError('INVALID_FILTER',message); };
const plain = value => value!==null && typeof value==='object' && !Array.isArray(value);

export function compileFilter(raw, selfId, depth=0) {
  if(!plain(raw)||depth>32)fail('Invalid filter structure.');
  const mapped=Object.create(null);
  for(const [input,value] of Object.entries(raw)) {
    const key=aliases[input]||input;
    if(!fields.has(key)||Object.hasOwn(mapped,key))fail('Unknown or duplicate filter field.');
    mapped[key]=value;
  }
  const out={};
  for(const name of arrays) {
    const value=mapped[name]; if(value===undefined){out[name]=[];continue;}
    const values=Array.isArray(value)?value:[value];
    if(values.some(x => name==='types' ? !(Number.isInteger(x)&&x>=0&&x<=2147483647) : typeof x!=='string'||!x||Buffer.byteLength(x)>4096))fail(`Invalid ${name}.`);
    if(['chatIds','senderIds'].includes(name))for(const id of values){try{requireInt64Id(id,'ID')}catch{fail(`Invalid ${name}.`)}}
    if(regexFields.has(name)) { try{out[name]=values.map(x=>RE2JS.compile(x));}catch{fail(`Invalid or unsupported ${name} regular expression.`)} }
    else out[name]=[...new Set(values)];
  }
  if(mapped.excludeSelf!==undefined&&typeof mapped.excludeSelf!=='boolean')fail('excludeSelf must be boolean.');
  out.excludeSelf=mapped.excludeSelf===true;
  for(const key of ['anyOf','allOf']) {
    if(mapped[key]===undefined){out[key]=[];continue;}
    if(!Array.isArray(mapped[key])||mapped[key].length===0)fail(`${key} must be a nonempty array.`);
    out[key]=mapped[key].map(x=>compileFilter(x,selfId,depth+1));
  }
  out.not=mapped.not===undefined?null:compileFilter(mapped.not,selfId,depth+1);
  return out;
}
export function filterNeeds(filter) {
  const out={chat:!!(filter.chatNames.length||filter.chatRegex.length),sender:!!(filter.senderNames.length||filter.senderRegex.length),text:!!(filter.contains.length||filter.textRegex.length||filter.excludeContains.length||filter.excludeTextRegex.length),self:filter.excludeSelf};
  for(const child of [...filter.anyOf,...filter.allOf,...(filter.not?[filter.not]:[])]) { const needs=filterNeeds(child);out.chat ||= needs.chat;out.sender ||= needs.sender;out.text ||= needs.text;out.self ||= needs.self; }
  return out;
}
export function filterMatches(f,event,selfId) {
  const chatSpecified=f.chatIds.length||f.chatNames.length||f.chatRegex.length;
  const senderSpecified=f.senderIds.length||f.senderNames.length||f.senderRegex.length;
  const textSpecified=f.contains.length||f.textRegex.length;
  const chatMatch=f.chatIds.includes(event.chatId) ? true : (f.chatNames.length||f.chatRegex.length) && !event.chatName ? null
    : f.chatNames.includes(event.chatName)||f.chatRegex.some(r=>typeof event.chatName==='string'&&r.test(event.chatName));
  const senderMatch=f.senderIds.includes(event.senderId) ? true : (f.senderNames.length||f.senderRegex.length) && !event.senderName ? null
    : f.senderNames.includes(event.senderName)||f.senderRegex.some(r=>typeof event.senderName==='string'&&r.test(event.senderName));
  const texts=[event.text,event.title].filter(value=>typeof value==='string');
  const and=values=>values.includes(false)?false:values.includes(null)?null:true;
  const or=values=>values.includes(true)?true:values.includes(null)?null:false;
  const not=value=>value===null?null:!value;
  const incomplete=event.textIncomplete===true;
  return and([!chatSpecified?true:chatMatch,!senderSpecified?true:senderMatch,!f.types.length||f.types.includes(event.type),
    !f.excludeSelf||!!(selfId&&typeof event.senderId==='string'&&event.senderId!==selfId),
    !textSpecified?true:incomplete?null:f.contains.some(x=>texts.some(text=>text.includes(x)))||f.textRegex.some(r=>texts.some(text=>r.test(text))),
    !f.excludeContains.length?true:incomplete?null:!f.excludeContains.some(x=>texts.some(text=>text.includes(x))),
    !f.excludeTextRegex.length?true:incomplete?null:!f.excludeTextRegex.some(r=>texts.some(text=>r.test(text))),
    !f.anyOf.length?true:or(f.anyOf.map(x=>filterMatches(x,event,selfId))),
    and(f.allOf.map(x=>filterMatches(x,event,selfId))),f.not?not(filterMatches(f.not,event,selfId)):true]);
}
export function queryFilter(params) {
  const obj=Object.create(null);
  for(const key of params.keys()) {
    if(Object.hasOwn(obj,key))continue;
    const values=params.getAll(key);
    if(key==='excludeSelf') {if(values.length!==1||!['true','false'].includes(values[0]))fail('Invalid excludeSelf.');obj[key]=values[0]==='true';}
    else if(key==='type'||key==='types') {if(values.some(v=>!/^(0|[1-9]\d{0,9})$/.test(v)))fail('Invalid type.');obj[key]=values.map(Number);}
    else obj[key]=values;
  }
  return obj;
}
