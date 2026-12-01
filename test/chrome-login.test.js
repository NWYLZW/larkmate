import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv,createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp,rm,symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname,join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decryptChromeCookie,makeCookie } from '../skills/larkmate/scripts/chrome-login-macos.mjs';

test('Chrome recovery only uses valid Feishu cookies and verifies encrypted host binding',()=>{
  const key=Buffer.alloc(16,7),host='.feishu.cn';
  function row(name,value,expires='0',domain=host){
    const cipher=createCipheriv('aes-128-cbc',key,Buffer.alloc(16,32));
    const data=Buffer.concat([createHash('sha256').update(domain).digest(),Buffer.from(value)]);
    return {host_key:domain,name,value:'',expires_utc:expires,encrypted_value:Buffer.concat([Buffer.from('v10'),cipher.update(data),cipher.final()])};
  }
  const good=row('session','secret');
  assert.equal(decryptChromeCookie(good,key,24),'secret');
  assert.equal(decryptChromeCookie({...good,host_key:'.other.feishu.cn'},key,24),null);
  assert.equal(decryptChromeCookie({...good,encrypted_value:Buffer.from('v20other')},key,24),null);
  const records=[good,row('expired','bad','1'),row('other','bad','0','.other.feishu.cn'),row('bad','x;y'),row('host','local','0','internal-api-lark-api.feishu.cn')];
  assert.equal(makeCookie(records,key,24,Date.now()),'session=secret; host=local');
});

test('installed Skill script works through a symlink',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'larkmate-skill-test-'));
  try {const scripts=dirname(fileURLToPath(new URL('../skills/larkmate/scripts/chrome-login-macos.mjs',import.meta.url)));
    await symlink(scripts,join(dir,'scripts'));
    const output=execFileSync(process.execPath,[join(dir,'scripts','chrome-login-macos.mjs'),'--help'],{encoding:'utf8'});
    assert.match(output,/--expect-user-id/);
  }finally{await rm(dir,{recursive:true,force:true})}
});
