import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm,stat,readdir,symlink,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {main} from '../scripts/cli.mjs';
import {Repository} from '../storage/repository.mjs';
import {loadConfig,dataRoot} from '../plugin/config.mjs';
import {StreaksAdapter} from '../adapters/streaks/index.mjs';

const run=promisify(execFile),cli=fileURLToPath(new URL('../scripts/cli.mjs',import.meta.url));
const owner='telos:'+'a'.repeat(64),otherOwner='telos:'+'b'.repeat(64);
async function setup(t) {
  const temp=await mkdtemp(join(tmpdir(),'habit-cli-test-')),root=join(temp,'data');
  t.after(()=>rm(temp,{recursive:true,force:true}));
  return {temp,root,args:['--data-dir',root],init:()=>main(['init','--owner',owner,'--name','阅读','--day-start','04:00','--data-dir',root])};
}
async function readJSON(path){return JSON.parse(await readFile(path,'utf8'));}

test('init is idempotent and preserves a disabled flag and unrelated configuration',async t=>{
  const s=await setup(t),first=await s.init();
  const configPath=join(s.root,'config.json'),config=await readJSON(configPath);
  await writeFile(configPath,JSON.stringify({...config,enabled:false,maxFollowupAgeMinutes:90}));
  const again=await s.init();
  assert.equal(again.habit.habit_id,first.habit.habit_id);
  assert.equal((await readJSON(configPath)).enabled,false);
  assert.equal((await readJSON(configPath)).maxFollowupAgeMinutes,90);
  assert.equal((await stat(configPath)).mode&0o777,0o600);
  assert.equal(again.app_updated,false);assert.equal(again.accepted_plan,false);
});
test('init refuses an owner or habit mismatch without replacing config or existing habit',async t=>{
  const s=await setup(t);await s.init();
  const configPath=join(s.root,'config.json'),before=await readFile(configPath,'utf8');
  await assert.rejects(main(['init','--owner',otherOwner,'--name','阅读','--day-start','04:00',...s.args]),/OWNER_ALREADY_CONFIGURED/);
  await assert.rejects(main(['init','--owner',owner,'--name','散步','--day-start','04:00',...s.args]),/EXISTING_HABIT_DIFFERS/);
  assert.equal(await readFile(configPath,'utf8'),before);
  assert.equal((await main(['context',...s.args])).habit.name,'阅读');
});
test('owner-only init leaves habit selection and day-start confirmation to conversational onboarding',async t=>{
  const s=await setup(t);
  const result=await main(['init','--owner',owner,...s.args]);
  assert.equal(result.habit,null);assert.ok(result.onboarding.next_question);
  assert.equal((await main(['context',...s.args])).habit,null);
});
test('init configures native workspace or exact session access without a Telos bridge',async t=>{
  const s=await setup(t),workspace=join(s.temp,'workspace');
  const result=await main(['init','--owner',owner,'--workspace',workspace,...s.args]);
  assert.equal(result.native_context_configured,true);assert.equal(result.bridge_required,false);
  let config=await readJSON(join(s.root,'config.json'));
  assert.deepEqual(config.native_context,{workspace_paths:[workspace],session_ids:[]});
  await main(['init','--owner',owner,'--session-id','approved-chat',...s.args]);
  config=await readJSON(join(s.root,'config.json'));
  assert.deepEqual(config.native_context,{workspace_paths:[workspace],session_ids:['approved-chat']});
  assert.equal(result.habit,null);
});
test('init infers only the explicitly selected existing Telos owner workspace',async t=>{
  const s=await setup(t),telosHome=join(s.temp,'telos'),trusted=join(telosHome,'users',owner.slice(6));
  await mkdir(trusted,{recursive:true});
  await mkdir(join(telosHome,'users',otherOwner.slice(6)),{recursive:true});
  const result=await main(['init','--owner',owner,'--telos-home',telosHome,...s.args]);
  assert.equal(result.native_context_configured,true);
  const config=await readJSON(join(s.root,'config.json'));
  assert.deepEqual(config.native_context.workspace_paths,[await realpath(trusted)]);
});
test('native access flags and config reject relative paths and broad invalid mappings',async t=>{
  const s=await setup(t);
  await assert.rejects(main(['init','--owner',owner,'--workspace','relative',...s.args]),/absolute/);
  await assert.rejects(stat(s.root),{code:'ENOENT'});
  for(const native_context of [{workspace_paths:['relative']},{session_ids:['']},{unknown:true},['wrong']])
    await assert.rejects(loadConfig({dataDir:s.root,native_context}),/INVALID_NATIVE/);
});
test('init rejects an invalid explicit day start before touching a new data directory',async t=>{
  const s=await setup(t);
  await assert.rejects(main(['init','--owner',owner,'--name','阅读','--day-start','25:00',...s.args]),/day_start/);
  await assert.rejects(stat(s.root),{code:'ENOENT'});
});
test('unverified bind cannot invoke an App read/write and does not persist a binding',async t=>{
  const s=await setup(t);await s.init();
  const path=join(s.temp,'unverified.json');
  await writeFile(path,JSON.stringify({version:1,timezone:'Asia/Shanghai',day_start:'04:00',target:{name:'阅读',kind:'positive',frequency:'daily',target:1},shortcuts:{read:{name:'Not actually verified',verified:false,unattended:true,input:'none',output:'json-v1',date:'today'}}}));
  const original=StreaksAdapter.prototype.read;let invoked=0;
  StreaksAdapter.prototype.read=async()=>{invoked++;throw new Error('MUST_NOT_READ_APP');};
  try {await assert.rejects(main(['bind','--binding',path,...s.args]),/VERIFIED_READ_SHORTCUT_REQUIRED/);}
  finally {StreaksAdapter.prototype.read=original;}
  assert.equal(invoked,0);assert.equal((await main(['context',...s.args])).habit.provider_binding,null);
});
test('bind rejects another task or day boundary before any external operation',async t=>{
  const s=await setup(t);await s.init();const path=join(s.temp,'bad-binding.json');
  await writeFile(path,JSON.stringify({version:1,timezone:'Asia/Shanghai',day_start:'00:00',target:{name:'散步'}}));
  await assert.rejects(main(['bind','--binding',path,...s.args]),/TASK_NAME_DIFFERS/);
  await writeFile(path,JSON.stringify({version:1,timezone:'Asia/Shanghai',day_start:'00:00',target:{name:'阅读'}}));
  await assert.rejects(main(['bind','--binding',path,...s.args]),/DAY_BOUNDARY_MISMATCH/);
  assert.equal((await main(['context',...s.args])).habit.binding_version,0);
});
test('subprocess export and restore recover the correct owner, disabled and with the original habit identity',async t=>{
  const s=await setup(t),first=await s.init(),backup=join(s.temp,'backup.json'),restored=join(s.temp,'restored');
  const exported=await run(process.execPath,[cli,'export','--output',backup,...s.args]);
  assert.equal(JSON.parse(exported.stdout).ok,true);assert.equal((await stat(backup)).mode&0o777,0o600);
  const reply=await run(process.execPath,[cli,'restore','--input',backup,'--data-dir',restored]);
  assert.equal(JSON.parse(reply.stdout).enabled,false);
  const config=await readJSON(join(restored,'config.json'));
  assert.equal(config.owner_key,owner);assert.equal(config.enabled,false);assert.equal(config.day_start,'04:00');
  const context=await main(['context','--data-dir',restored]);assert.equal(context.habit.habit_id,first.habit.habit_id);
});
test('export refuses to overwrite any existing output, including config.json',async t=>{
  const s=await setup(t);await s.init();const configPath=join(s.root,'config.json'),before=await readFile(configPath,'utf8');
  await assert.rejects(main(['export','--output',configPath,...s.args]),{code:'EEXIST'});
  assert.equal(await readFile(configPath,'utf8'),before);
});
test('restore requires a new/empty directory and cannot replace an existing config-only installation',async t=>{
  const s=await setup(t);await s.init();const backup=join(s.temp,'backup.json');await main(['export','--output',backup,...s.args]);
  const target=join(s.temp,'existing');await mkdir(target);const configPath=join(target,'config.json');await writeFile(configPath,'{"enabled":false}');
  const before=await readFile(configPath,'utf8');
  await assert.rejects(main(['restore','--input',backup,'--data-dir',target]),/RESTORE_REQUIRES_NEW_EMPTY_DIRECTORY/);
  assert.equal(await readFile(configPath,'utf8'),before);assert.deepEqual(await readdir(target),['config.json']);
  await assert.rejects(main(['restore','--input',backup,...s.args]),/RESTORE_REQUIRES_NEW_EMPTY_DIRECTORY/);
  const alias=join(s.temp,'alias');await symlink(target,alias);
  await assert.rejects(main(['restore','--input',backup,'--data-dir',alias]),/RESTORE_REQUIRES_NEW_EMPTY_DIRECTORY/);
});
test('restore validates owner, schema and rows before creating a target directory',async t=>{
  const s=await setup(t);await s.init();const backup=join(s.temp,'backup.json');await main(['export','--output',backup,...s.args]);
  const original=await readJSON(backup),target=join(s.temp,'should-remain-absent');
  for(const patch of [{schema_version:99},{dataset_owner:'unknown-person'},{tables:{...original.tables,habits:[{...original.tables.habits[0],owner_key:otherOwner}]}}]) {
    await writeFile(backup,JSON.stringify({...original,...patch}));
    await assert.rejects(main(['restore','--input',backup,'--data-dir',target]),/INCOMPATIBLE_BACKUP|INVALID_BACKUP_OWNER|BACKUP_OWNER_MISMATCH/);
    await assert.rejects(stat(target),{code:'ENOENT'});
  }
});
test('admin subprocess refuses a database held by a live plugin and explains stopping it',async t=>{
  const s=await setup(t);await s.init();const repository=new Repository({path:join(s.root,'habit-coach.sqlite')});
  try {
    await assert.rejects(run(process.execPath,[cli,'context',...s.args]),error=>error.code===1&&/DATABASE_IN_USE: stop the other habit-coach process/.test(error.stderr));
  }finally{repository.close();}
  assert.match((await main(['help'])).usage.join('\n'),/stop the habit plugin before admin DB commands/);
});
test('CLI rejects command/option typos before touching data directories',async t=>{
  const s=await setup(t);
  await assert.rejects(main(['restore','--input','x','--data-dr',s.root]),/Unknown option/);
  await assert.rejects(main(['typo','--data-dir',s.root]),/Unknown command/);
  await assert.rejects(main(['context','--data-dir',s.root,'--data-dir',s.root]),/Duplicate option/);
  await assert.rejects(stat(s.root),{code:'ENOENT'});
});
test('config accepts only an object, valid authorized owner, boolean enable and absolute data path',async t=>{
  const s=await setup(t);await mkdir(s.root);
  for(const value of [null,[],42,'wrong']) {
    await writeFile(join(s.root,'config.json'),JSON.stringify(value));
    await assert.rejects(loadConfig({dataDir:s.root}),/INVALID_CONFIG_OBJECT/);
  }
  await writeFile(join(s.root,'config.json'),JSON.stringify({owner_key:'someone'}));
  await assert.rejects(loadConfig({dataDir:s.root}),/INVALID_AUTHORIZED_OWNER/);
  await writeFile(join(s.root,'config.json'),JSON.stringify({owner_key:owner,enabled:'yes'}));
  await assert.rejects(loadConfig({dataDir:s.root}),/INVALID_ENABLED_SETTING/);
  assert.throws(()=>dataRoot('relative/path'),/ABSOLUTE/);
});
