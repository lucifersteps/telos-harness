import {homedir} from 'node:os';
import {resolve,join,isAbsolute} from 'node:path';
import {readFile} from 'node:fs/promises';
import {habitDay} from '../core/time.mjs';
import {validateManagementConfig} from '../adapters/streaks/management.mjs';
import {validateCompletionConfig} from '../core/completion-binding.mjs';

export function dataRoot(value) {
  const root=value??process.env.DSH_HABIT_COACH_HOME??join(process.env.DSH_HOME??join(homedir(),'.dsh'),'habit-coach');
  if(!isAbsolute(root))throw new Error('HABIT_DATA_PATH_MUST_BE_ABSOLUTE');
  return resolve(root);
}
export async function loadConfig(options={}) {
  const root=dataRoot(options.dataDir);
  let saved={};
  try{saved=JSON.parse(await readFile(join(root,'config.json'),'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
  if(!saved||typeof saved!=='object'||Array.isArray(saved))throw new Error('INVALID_CONFIG_OBJECT');
  const config={...saved,...options,dataDir:root};
  validateManagementConfig(config.streaks_management);
  validateCompletionConfig(config.streaks_completion);
  if(config.owner_key!==undefined&&!/^telos:[a-f0-9]{64}$/.test(config.owner_key))throw new Error('INVALID_AUTHORIZED_OWNER');
  if(config.enabled!==undefined&&typeof config.enabled!=='boolean')throw new Error('INVALID_ENABLED_SETTING');
  if(config.native_context!==undefined) {
    const native=config.native_context;
    if(!native||typeof native!=='object'||Array.isArray(native)||Object.keys(native).some(key=>!['workspace_paths','session_ids'].includes(key)))throw new Error('INVALID_NATIVE_CONTEXT');
    if(native.workspace_paths!==undefined&&(!Array.isArray(native.workspace_paths)||native.workspace_paths.some(path=>typeof path!=='string'||!isAbsolute(path))))throw new Error('INVALID_NATIVE_WORKSPACES');
    if(native.session_ids!==undefined&&(!Array.isArray(native.session_ids)||native.session_ids.some(id=>typeof id!=='string'||!id.trim()||id.length>1024)))throw new Error('INVALID_NATIVE_SESSIONS');
  }
  habitDay(new Date(),config.timezone??'Asia/Shanghai',config.day_start??'00:00');
  if(config.maxFollowupAgeMinutes!==undefined&&(!Number.isInteger(config.maxFollowupAgeMinutes)||config.maxFollowupAgeMinutes<1||config.maxFollowupAgeMinutes>1440))throw new Error('INVALID_FOLLOWUP_EXPIRY');
  return config;
}
