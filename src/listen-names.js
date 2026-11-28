import { LarkMateClient } from './client.js';

// Names are resolved only for filters that need them. Failed lookups are not cached.
export function createNameResolver(gateway, selfId, {ttlMs=60000}={}) {
  const client=new LarkMateClient(gateway), chats=new Map(), senders=new Map(), inFlight=new Map();
  async function cached(kind,id,load) {
    if(!id)return null;const cache=kind==='chat'?chats:senders,old=cache.get(id);
    if(old&&old.expiry>Date.now())return old.value;
    const key=kind+':'+id;if(inFlight.has(key))return inFlight.get(key);
    const promise=(async()=>{try{const value=await load();if(typeof value==='string'&&value){cache.delete(id);if(cache.size>=10000)cache.delete(cache.keys().next().value);cache.set(id,{value,expiry:Date.now()+ttlMs});return value}return null}catch{return null}finally{inFlight.delete(key)}})();
    inFlight.set(key,promise);return promise;
  }
  async function sender(id) {return cached('sender',id,async()=>{
    const r=await gateway.call(46,'PullChattersByIdsRequest',{chatterIds:[id],needBotInfo:true,notSubscribeChatters:true},{operation:'listen-resolve-sender'});
    const chatter=gateway.decode('PullChattersByIdsResponse',r.packet.payload).chatters?.[id];
    return String(chatter?.id||'')===id?chatter.name:null;
  });}
  async function chat(id) {return cached('chat',id,async()=>{
    const info=await client.chatInfo(id);if(info.name)return info.name;
    if(info.type==='p2p') {const members=(await client.members({chatId:id,limit:20})).items;const person=members.find(x=>x.id!==selfId)||members.find(x=>x.id===selfId);return person?.name||null;}
    return null;
  });}
  return async (event,needs)=>{
    const [chatName,senderName]=await Promise.all([needs.chat?chat(event.chatId):null,needs.sender?sender(event.senderId):null]);
    return {...(needs.chat?{chatName}:{}),...(needs.sender?{senderName}:{})};
  };
}
