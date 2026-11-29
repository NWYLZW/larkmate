import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,chmod,rm,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {loadProtectedCookie} from '../src/credentials.js';

test('account credential files must be private, regular and contain a valid cookie',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'larkmate-account-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const path=join(dir,'credentials.json');await writeFile(path,JSON.stringify({cookie:'test-cookie'}),{mode:0o600});
 assert.equal(await loadProtectedCookie(path),'test-cookie');
 await chmod(path,0o644);await assert.rejects(loadProtectedCookie(path),{code:'CREDENTIALS_UNAVAILABLE'});
 await chmod(path,0o600);await symlink(path,join(dir,'link'));await assert.rejects(loadProtectedCookie(join(dir,'link')),{code:'CREDENTIALS_UNAVAILABLE'});
 await writeFile(path,JSON.stringify({}));await assert.rejects(loadProtectedCookie(path),{code:'CREDENTIALS_UNAVAILABLE'});
});
