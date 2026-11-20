import {mkdtemp,writeFile,readFile,stat,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {normalizeSchedule} from '../../core/schedule.mjs';

import {inspectBackup,nativeCreateRequest,isVerifiedExportVersion} from './backup.mjs';
import {validateNativeCompletion} from '../../core/native-completion.mjs';
import {runShortcutFile} from './transport.mjs';
import {UNIFIED_SHORTCUT} from './actions.mjs';
const text=(s)=>typeof s==='string'&&s.trim().length>0&&s.length<=512&&!s.includes('\0');
const actions=['inspect','create','update','delete'];
export function validateManagementConfig(config) {
  if(config===undefined)return;
  if(!config||config.version!==1||!Array.isArray(config.schedules)||config.schedules.some(k=>!['daily','weekdays','weekly_days','weekly_times','every_n_days','month_days'].includes(k)))throw new Error('INVALID_MANAGEMENT_CONFIG');
  if(config.unified_shortcut!==undefined&&(config.unified_shortcut!==UNIFIED_SHORTCUT||config.shortcuts?.inspect?.protocol!=='streaks-backup-v2'||Object.values(config.shortcuts??{}).some(s=>s.name!==UNIFIED_SHORTCUT)))throw new Error('INVALID_UNIFIED_SHORTCUT_CONFIG');
  validateNativeCompletion(config.native_completion);
  if(config.native_completion&&config.shortcuts?.inspect?.protocol!=='streaks-backup-v2')throw Error('NATIVE_COMPLETION_REQUIRES_BACKUP');
  for(const action of actions) {
    const s=config.shortcuts?.[action];
    if(s!==undefined&&(!s||!text(s.name)||s.name.startsWith('-')||typeof s.verified!=='boolean'||typeof s.unattended!=='boolean'||!['task-management-v1',...(action==='inspect'?['streaks-backup-v2']:action==='create'?['streaks-create-weekdays-v1']:[])].includes(s.protocol)))throw new Error('INVALID_MANAGEMENT_SHORTCUT');
  }
  if(config.shortcuts?.inspect?.protocol==='streaks-backup-v2') {
    if(!isVerifiedExportVersion(config.export_app_version)||config.schedules.some(s=>!['daily','weekdays'].includes(s))||config.shortcuts.update||config.shortcuts.delete||config.shortcuts.create&&config.shortcuts.create.protocol!=='streaks-create-weekdays-v1')throw new Error('INVALID_NATIVE_MANAGEMENT_CONFIG');
  } else if(config.shortcuts?.create?.protocol==='streaks-create-weekdays-v1')throw new Error('NATIVE_CREATE_REQUIRES_BACKUP_INSPECT');
}
export function taskObservation(task) {
  if(!task||!text(task.task_id)||!text(task.name)||task.kind!=='positive'||task.target!==1)throw new Error('INVALID_MANAGEMENT_TASK');
  return {task_id:task.task_id,name:task.name,kind:'positive',target:1,schedule:normalizeSchedule(task.schedule),...(text(task.creation_key)?{creation_key:task.creation_key}:{})};
}
/** Fixed locally configured Shortcuts only; the model cannot select executables or certify capabilities. */
export class StreaksManagementAdapter {
  constructor({config,runner=runShortcutFile,timeout=20000}={}) {
    validateManagementConfig(config);
    if(!Number.isInteger(timeout)||timeout<100||timeout>120000)throw new Error('INVALID_MANAGEMENT_TIMEOUT');
    this.config=structuredClone(config);this.runner=runner;this.timeout=timeout;
  }
  capabilities() {
    const enabled=a=>this.config?.shortcuts?.[a]?.verified===true&&this.config.shortcuts[a].unattended===true;
    const inspect=enabled('inspect');
    const reasons=Object.fromEntries(actions.filter(a=>!enabled(a)||!inspect).map(a=>[a,!this.config?.shortcuts?.[a]?'SHORTCUT_NOT_CONFIGURED':!inspect?'INSPECTION_NOT_VERIFIED':'SHORTCUT_NOT_VERIFIED_FOR_UNATTENDED_RUN']));
    if(this.config?.shortcuts?.inspect?.protocol==='streaks-backup-v2') {
      reasons.update='NATIVE_UPDATE_HAS_UNVERIFIED_COMPLETION_SIDE_EFFECT';
      reasons.delete='NATIVE_DELETE_ACTION_NOT_VERIFIED';
    }
    return {inspect,...(this.config?.native_completion?{complete_created:inspect}:{}),create:inspect&&enabled('create'),update:inspect&&enabled('update'),delete:inspect&&enabled('delete'),schedules:inspect?[...this.config.schedules]:[],reason:inspect?null:'STREAKS_MANAGEMENT_NOT_VERIFIED',reasons};
  }
  async run(action,payload,{signal}={}) {
    if(!actions.includes(action)||!this.capabilities()[action])throw new Error('STREAKS_MANAGEMENT_NOT_VERIFIED');
    if(payload.schedule&&!this.capabilities().schedules.includes(normalizeSchedule(payload.schedule).kind))throw new Error('STREAKS_SCHEDULE_NOT_VERIFIED');
    signal?.throwIfAborted();
    const dir=await mkdtemp(join(tmpdir(),'dsh-streaks-management-'));
    try {
      const unified=!!this.config.unified_shortcut;
      const input=join(dir,unified||this.config.shortcuts[action].protocol==='streaks-create-weekdays-v1'?'input.txt':'input.json'),output=join(dir,this.config.shortcuts[action].protocol==='task-management-v1'?'output.json':'output');
      const protocol=this.config.shortcuts[action].protocol;
      const request=protocol==='streaks-create-weekdays-v1'?nativeCreateRequest(payload):{version:1,action,...payload};
      if(unified)request.action=action;
      await writeFile(input,JSON.stringify(request),{mode:0o600});
      await this.runner('/usr/bin/shortcuts',['run',this.config.shortcuts[action].name,...(protocol==='streaks-backup-v2'&&!unified?[]:['-i',input]),'-o',output],{signal,timeout:this.timeout,maxBuffer:1024*1024,encoding:'utf8'});
      const size=await stat(output);
      if(!size.isFile()||size.size>8*1024*1024)throw new Error('MANAGEMENT_OUTPUT_TOO_LARGE');
      const raw=await readFile(output,'utf8');
      if(protocol==='streaks-create-weekdays-v1') {
        if(raw.trim()==='{"error":"UNSUPPORTED_SCHEDULE_CODE"}')throw new Error('STREAKS_SCHEDULE_NOT_VERIFIED');
        return {receipt_text:raw.trim()};
      }
      if(protocol==='streaks-backup-v2')return JSON.parse(raw);
      const result=JSON.parse(raw);
      if(result?.version!==1)throw new Error('INVALID_MANAGEMENT_RESPONSE');
      return result;
    } finally {await rm(dir,{recursive:true,force:true});}
  }
  async inspect(query,options) {
    const result=await this.run('inspect',query,options);
    if(this.config.shortcuts.inspect.protocol==='streaks-backup-v2')return inspectBackup(result,query,this.config.export_app_version);
    if(!Array.isArray(result.tasks)||result.tasks.length>500)throw new Error('INVALID_MANAGEMENT_TASK_LIST');
    const tasks=result.tasks.map(taskObservation);
    if(new Set(tasks.map(t=>t.task_id)).size!==tasks.length)throw new Error('DUPLICATE_MANAGEMENT_TASK_IDS');
    // Do not rely on server-side filtering alone.
    return tasks.filter(t=>(!query.task_id||t.task_id===query.task_id)&&(!query.name||t.name===query.name));
  }
  async write(action,request,options) {
    if(!['create','update','delete'].includes(action))throw new Error('INVALID_MANAGEMENT_ACTION');
    const result=await this.run(action,request,options);
    if(this.config.shortcuts[action].protocol==='streaks-create-weekdays-v1') {
      const tasks=await this.inspect({name:request.name},options);
      const found=tasks.filter(t=>t.creation_key===request.request_id);
      if(found.length!==1)throw new Error('CREATED_TASK_ID_UNCONFIRMED');
      return {task_id:found[0].task_id};
    }
    if(!text(result.task_id))throw new Error('CREATED_TASK_ID_UNCONFIRMED');
    if(action==='delete') {
      if(result.task_id!==request.task_id||result.deleted!==true)throw new Error('DELETION_RECEIPT_UNCONFIRMED');
      return {task_id:result.task_id,deleted:true};
    }
    return {task_id:result.task_id}; // A write receipt is not readback evidence.
  }
  async exists(task_id,options) {
    if(!text(task_id))throw new Error('INVALID_MANAGEMENT_TASK_ID');
    // A filtered/empty search is not evidence of deletion. Require the entire
    // verified inventory, including archived tasks, from a capable bridge.
    const result=await this.run('inspect',{inventory:true},options);
    if(result.inventory_complete!==true||!Array.isArray(result.task_ids)||result.task_ids.length>500||result.task_ids.some(id=>!text(id))||new Set(result.task_ids).size!==result.task_ids.length)throw new Error('DELETION_INVENTORY_UNCONFIRMED');
    return result.task_ids.includes(task_id);
  }
}
