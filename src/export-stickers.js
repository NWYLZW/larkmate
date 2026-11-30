import { mkdir, writeFile, link, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { FeishuError } from './errors.js';

// All file paths remain in the caller process, including for delegated clients.
export async function exportStickers(client, { output, limit } = {}) {
  if (typeof output !== 'string' || !output.trim()) throw new FeishuError('INVALID_ARGUMENT', 'An output directory is required.');
  if (limit != null && (!Number.isSafeInteger(limit) || limit < 1)) throw new FeishuError('INVALID_ARGUMENT', 'limit must be a positive integer.');
  const collection=await client.stickerList();
  const items=limit == null ? collection.items : collection.items.slice(0,limit);
  try { await mkdir(output,{mode:0o700}); }
  catch(error) { throw new FeishuError('EXPORT_WRITE_FAILED',error.code==='EEXIST'?'Output directory already exists; choose a new path.':'Could not create the output directory.'); }
  const results=new Array(items.length); let next=0;
  const worker=async()=>{while(next<items.length){const index=next++,item=items[index],id=item.id || item.key;
    const name=String(index+1).padStart(4,'0')+'-'+(typeof id==='string'&&/^[\w.-]{1,200}$/.test(id)?id:'unknown');
    const partial=join(output,`${name}.partial`);
    try{const result=await client.downloadSticker({stickerId:id,output:partial});
      const extension=['png','jpg','gif','webp','bin'].includes(result.extension)?result.extension:'bin';
      const filename=`${name}.${extension}`;await link(partial,join(output,filename));await unlink(partial);
      results[index]={...item,status:'saved',file:filename,bytes:result.bytes,mime:result.mime};
    }catch(error){results[index]={...item,status:'failed',error:error.code||'DOWNLOAD_FAILED'};}
  }};
  try {
    await Promise.all(Array.from({length:Math.min(3,items.length)},worker));
    const failed=results.filter(x=>x.status==='failed').length;
    const manifest={version:1,collectionSize:collection.items.length,requested:items.length,saved:items.length-failed,failed,updateTime:collection.updateTime,items:results};
    await writeFile(join(output,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx',mode:0o600});
    return {status:failed?'partial':'exported',output,collectionSize:collection.items.length,requested:items.length,saved:items.length-failed,failed,manifest:join(output,'manifest.json')};
  } catch(error) { throw new FeishuError('EXPORT_INCOMPLETE','Sticker export did not finish; inspect the output directory.',{output,cause:error.code||'WRITE_FAILED'}); }
}
