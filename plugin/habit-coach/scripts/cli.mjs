#!/usr/bin/env node
import {mkdir,readFile,writeFile,rename,readdir,lstat,rm,realpath} from 'node:fs/promises';
import {join,resolve,isAbsolute} from 'node:path';
import {homedir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {Repository,SCHEMA_VERSION} from '../storage/repository.mjs';
import {HabitService} from '../core/service.mjs';
import {StreaksAdapter,habitDay,fingerprintTask} from '../adapters/streaks/index.mjs';
import {loadConfig,dataRoot} from '../plugin/config.mjs';

function parse(argv) {
  const [command='help',...rest]=argv;const options={};
  const allowed={help:[],doctor:['data-dir'],owners:['telos-home'],init:['owner','name','day-start','data-dir','workspace','session-id','telos-home'],context:['data-dir'],bind:['binding','data-dir'],export:['output','data-dir'],restore:['input','data-dir']};
  if(!Object.hasOwn(allowed,command))throw new Error('Unknown command; use help');
  for(let i=0;i<rest.length;i+=2){
    if(!rest[i].startsWith('--')||rest[i+1]===undefined||rest[i+1].startsWith('--'))throw new Error('Options require --name value');
    const key=rest[i].slice(2);
    if(!allowed[command].includes(key))throw new Error(`Unknown option for ${command}: --${key}`);
    if(Object.hasOwn(options,key))throw new Error(`Duplicate option: --${key}`);
    options[key]=rest[i+1];
  }
  return {command,options};
}
async function json(path){return JSON.parse(await readFile(resolve(path),'utf8'));}
async function atomicJSON(path,value) {
  const temporary=path+'.'+randomUUID()+'.tmp';
  try {await writeFile(temporary,JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'});await rename(temporary,path);}
  finally {await rm(temporary,{force:true});}
}
async function assertRestoreTarget(root) {
  let stat;try{stat=await lstat(root);}catch(error){if(error.code==='ENOENT')return;throw error;}
  if(!stat.isDirectory()||stat.isSymbolicLink()||(await readdir(root)).length)throw new Error('RESTORE_REQUIRES_NEW_EMPTY_DIRECTORY: existing files and config are never overwritten');
}
export async function main(argv=process.argv.slice(2)) {
  const {command,options}=parse(argv);
  if(command==='help')return {usage:[
    'doctor [--data-dir ABSOLUTE_PATH]',
    'owners --telos-home ABSOLUTE_PATH (lists trusted owner candidates only)',
    'init --owner telos:HASH [--workspace ABSOLUTE_PATH | --session-id DSH_SESSION_ID] [--telos-home ABSOLUTE_PATH] [--name "习惯名称"] [--day-start HH:mm] [--data-dir ABSOLUTE_PATH]',
    'context [--data-dir ABSOLUTE_PATH]',
    'bind --binding VERIFIED_BINDING.json [--data-dir ABSOLUTE_PATH]',
    'export --output NEW_BACKUP.json [--data-dir ABSOLUTE_PATH]',
    'restore --input BACKUP.json --data-dir NEW_EMPTY_DIRECTORY',
    'Requires Node >=22.13; stop the habit plugin before admin DB commands. No App writes are made by these commands.'
  ]};
  if(command==='owners') {
    if(!options['telos-home'])throw new Error('--telos-home required');
    const names=await readdir(join(resolve(options['telos-home']),'users'));
    return {candidates:names.filter(n=>/^[a-f0-9]{64}$/.test(n)).map(n=>'telos:'+n),note:'Choose the authorized personal owner locally; never expose owner choice as model tool input.'};
  }
  const root=dataRoot(options['data-dir']);
  // Check before loading config or opening SQLite: restoration must not touch an
  // existing installation, even if it contains only configuration and no habits.
  if(command==='restore') {
    if(!options.input||!options['data-dir'])throw new Error('restore requires --input and a NEW --data-dir');
    await assertRestoreTarget(root);
  }
  const config=await loadConfig({dataDir:root});
  const adapter=new StreaksAdapter();
  if(command==='doctor')return {node:process.version,data_directory:root,authorized_owner_configured:!!config.owner_key,configured_day_start:config.day_start??'not confirmed',enabled:config.enabled!==false,
    shortcuts:await adapter.probe(),bridge_required:false,native_context_configured:!!(config.native_context?.workspace_paths?.length||config.native_context?.session_ids?.length),automatic_followup:'Optional host capability; not required for habit tools',v1:'positive daily once; no history writes, task creation or App pause',database_note:'Admin commands require exclusive database access; stop plugin first.'};
  if(command==='init') {
    if(!/^telos:[a-f0-9]{64}$/.test(options.owner??''))throw new Error('--owner telos:HASH required; use owners command locally');
    if(options['day-start']!==undefined)habitDay(new Date(),'Asia/Shanghai',options['day-start']);
    if(options.workspace!==undefined&&!isAbsolute(options.workspace))throw new Error('--workspace must be absolute');
    if(options['telos-home']!==undefined&&!isAbsolute(options['telos-home']))throw new Error('--telos-home must be absolute');
    if(options['session-id']!==undefined&&(!options['session-id'].trim()||options['session-id'].length>1024))throw new Error('Invalid --session-id');
    if(config.owner_key&&config.owner_key!==options.owner)throw new Error('OWNER_ALREADY_CONFIGURED');
    const native={workspace_paths:[...(config.native_context?.workspace_paths??[])],session_ids:[...(config.native_context?.session_ids??[])]};
    if(options.workspace)native.workspace_paths.push(resolve(options.workspace));
    if(options['session-id'])native.session_ids.push(options['session-id']);
    if(!native.workspace_paths.length&&!native.session_ids.length) {
      const telosHome=options['telos-home']??process.env.TELOS_HOME??join(process.env.DSH_HOME??join(homedir(),'.dsh'),'telos');
      const candidate=join(telosHome,'users',options.owner.slice('telos:'.length));
      try {if((await lstat(candidate)).isDirectory())native.workspace_paths.push(await realpath(candidate));}
      catch(error){if(error.code!=='ENOENT')throw error;}
    }
    native.workspace_paths=[...new Set(native.workspace_paths)];native.session_ids=[...new Set(native.session_ids)];
    await mkdir(root,{recursive:true,mode:0o700});
    const repository=new Repository({path:join(root,'habit-coach.sqlite')});
    try {
      repository.claimOwner(options.owner);
      let habit=repository.current(options.owner);
      if(!habit&&repository.listHabits(options.owner).length)throw Error('AMBIGUOUS_HABIT: init cannot replace multiple existing habits');
      if(!habit&&options.name)habit=repository.createHabit(options.owner,{name:options.name,timezone:'Asia/Shanghai',day_start:options['day-start']??config.day_start??'00:00'});
      if(habit&&((options.name&&habit.name!==options.name)||(options['day-start']&&habit.day_start!==options['day-start'])))throw new Error('EXISTING_HABIT_DIFFERS: do not overwrite existing state');
      const service=new HabitService({repository,adapter,day_start:options['day-start']??config.day_start??'00:00'});
      const owner={owner_key:options.owner,session_id:'local-setup',source_event_id:'local-init:'+randomUUID(),input_kind:'user',timezone:'Asia/Shanghai'};
      if(habit&&options['day-start'])service.setup(owner,{habit_id:habit.habit_id,answers:{day_start:options['day-start'],day_start_confirmed:true}});
      const {dataDir,...saved}=config;
      await atomicJSON(join(root,'config.json'),{...saved,owner_key:options.owner,enabled:config.enabled??true,native_context:native,timezone:'Asia/Shanghai',...(options['day-start']?{day_start:options['day-start']}:{})});
      return {ok:true,native_context_configured:!!(native.workspace_paths.length||native.session_ids.length),bridge_required:false,habit:habit?{habit_id:habit.habit_id,name:habit.name,day_start:habit.day_start}:null,onboarding:service.context(owner).onboarding,accepted_plan:false,app_updated:false,...(!native.workspace_paths.length&&!native.session_ids.length?{installation_note:'No existing authorized workspace found; finish local authorization using --workspace or --session-id. Habit selection remains conversational.'}:{})};
    }finally{repository.close();}
  }
  if(command==='restore') {
    const backup=await json(options.input);
    if(![1,SCHEMA_VERSION].includes(backup?.schema_version))throw new Error('INCOMPATIBLE_BACKUP');
    if(!/^telos:[a-f0-9]{64}$/.test(backup.dataset_owner??''))throw new Error('INVALID_BACKUP_OWNER');
    const validation=new Repository({path:':memory:'});
    try {
      validation.importData(backup);
      for(const row of backup.tables.habits) {
        const habit=JSON.parse(row.payload);
        habitDay(new Date(),habit.timezone,habit.day_start);
      }
    }finally{validation.close();}
    const repository=new Repository({path:join(root,'habit-coach.sqlite')});
    try {
      const restored=repository.importData(backup);
      const h=repository.current(backup.dataset_owner);
      await writeFile(join(root,'config.json'),JSON.stringify({owner_key:backup.dataset_owner,enabled:false,timezone:h?.timezone??'Asia/Shanghai',day_start:h?.day_start??'00:00'},null,2)+'\n',{mode:0o600,flag:'wx'});
      return {...restored,enabled:false,note:'State restored disabled. Reconcile native task IDs and Streaks binding before enabling; host tasks are not recreated by restore.'};
    }finally{repository.close();}
  }
  if(!config.owner_key)throw new Error('Run init with the authorized owner first');
  const repository=new Repository({path:join(root,'habit-coach.sqlite')});
  try {
    repository.assertOwner(config.owner_key);
    const habit=repository.current(config.owner_key);
    if(command==='context')return {...new HabitService({repository,adapter}).context({owner_key:config.owner_key,session_id:'local-admin',source_event_id:'local-context',input_kind:'user'}),plans:habit?repository.getPlans(config.owner_key,habit.habit_id):[]};
    if(command==='export') {
      if(!options.output)throw new Error('--output required');
      await writeFile(resolve(options.output),JSON.stringify(repository.exportData(config.owner_key),null,2)+'\n',{mode:0o600,flag:'wx'});
      return {ok:true,output:resolve(options.output),schema_version:SCHEMA_VERSION};
    }
    if(command==='bind') {
      if(!options.binding||!habit)throw new Error('--binding and an existing habit required');
      if(!habit.onboarding?.day_start_confirmed)throw new Error('DAY_START_NOT_CONFIRMED: continue conversational setup first');
      const binding=await json(options.binding);
      if(binding.target?.name!==(habit.onboarding?.streaks_task_name??habit.name))throw new Error('TASK_NAME_DIFFERS_FROM_SELECTED_HABIT');
      if(binding.timezone!==habit.timezone||binding.day_start!==habit.day_start)throw new Error('BINDING_DAY_BOUNDARY_MISMATCH');
      if(!adapter.capabilities(binding).read)throw new Error('VERIFIED_READ_SHORTCUT_REQUIRED');
      const observation=await adapter.read(binding,{day:habitDay(new Date(),habit.timezone,habit.day_start)});
      const updated=repository.setBinding(config.owner_key,habit.habit_id,{...binding,fingerprint:fingerprintTask(binding.target,binding)});
      return {ok:true,binding_version:updated.binding_version,observation,capabilities:adapter.capabilities(binding),app_updated:false};
    }
    throw new Error('Unknown command; use help');
  }finally{repository.close();}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().then(value=>process.stdout.write(JSON.stringify(value,null,2)+'\n')).catch(error=>{process.stderr.write(String(error.message)+'\n');process.exitCode=1;});
