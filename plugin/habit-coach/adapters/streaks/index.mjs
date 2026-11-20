import {createHash} from 'node:crypto';
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runShortcutFile} from './transport.mjs';

const STATUSES = new Set(['complete', 'incomplete', 'unknown', 'paused', 'archived']);
const HISTORY_STATUSES = new Set(['complete', 'missed', 'skipped', 'partial', 'unknown']);
export class StreaksCapabilityError extends Error {
  constructor(message, code = 'STREAKS_CAPABILITY_UNAVAILABLE') { super(message); this.name = 'StreaksCapabilityError'; this.code = code; }
}
const fail = (message, code) => { throw new StreaksCapabilityError(message, code); };
const text = (value, label) => { if (typeof value !== 'string' || !value.trim() || value.length > 512 || value.includes('\0')) fail(`Invalid ${label}`); return value; };
function validDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value) || new Date(`${value}T12:00:00Z`).toISOString().slice(0,10) !== value) fail('Expected an ISO habit date');
  return value;
}
export function habitDay(now = new Date(), timezone = 'Asia/Shanghai', dayStart = '00:00') {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(dayStart)) fail('day_start must be HH:mm');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone: timezone, year:'numeric', month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(now)).map(p => [p.type,p.value]));
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  if (`${parts.hour}:${parts.minute}` >= dayStart) return day;
  return new Date(Date.parse(`${day}T12:00:00Z`) - 86400000).toISOString().slice(0,10);
}
function descriptor(target, options = {}) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) fail('Missing fixed Streaks task descriptor');
  const result = {name:text(target.name,'task name'),kind:target.kind,frequency:target.frequency,target:target.target,
    timezone:options.timezone ?? target.timezone ?? 'Asia/Shanghai',day_start:options.day_start ?? target.day_start ?? '00:00'};
  if (result.kind !== 'positive' || result.frequency !== 'daily' || result.target !== 1) fail('V1 supports positive, daily, once-per-day tasks only');
  habitDay(new Date(), result.timezone, result.day_start);
  if (target.task_id !== undefined) result.task_id = text(target.task_id, 'real task ID');
  return result;
}
export function fingerprintTask(target, options = {}) {
  return createHash('sha256').update(JSON.stringify(descriptor(target, options))).digest('hex');
}
function expected(binding) {
  if (binding?.version !== 1) fail('Streaks binding version 1 required');
  const task = descriptor(binding.target, binding);
  const fingerprint = fingerprintTask(task);
  if (binding.fingerprint !== undefined && binding.fingerprint !== fingerprint) fail('Binding fingerprint does not match its task descriptor','STREAKS_BINDING_CHANGED');
  return {task,fingerprint};
}
function shortcutSpec(binding, action) {
  expected(binding);
  const s = binding.shortcuts?.[action];
  if (!s || s.verified !== true || s.unattended !== true) fail(`The ${action} shortcut has not been verified for unattended execution`);
  text(s.name, 'shortcut name');
  if (s.name.startsWith('-')) fail('Shortcut name cannot begin with an option prefix');
  if (!['none','json-v1'].includes(s.input)) fail('Shortcut input protocol is not verified');
  if (!['today','input'].includes(s.date)) fail('Shortcut date behavior is not verified');
  if (s.date === 'input' && s.input !== 'json-v1') fail('Historical date support requires a verified input protocol');
  const output = {read:'json-v1',complete:'none',history:'csv-v1'}[action];
  if (s.output !== output) fail(`Unsupported ${action} output protocol`);
  if (action === 'history') {
    if (!s.columns?.day || !s.columns?.status || (!s.columns.task_id && !s.columns.name) || !s.statuses) fail('History requires verified CSV columns and status mappings');
    for (const status of Object.values(s.statuses)) if (!HISTORY_STATUSES.has(status)) fail('Unsupported history status mapping');
  }
  return s;
}
function sanitizedError(error) { return {code:typeof error?.code === 'string' ? error.code : 'STREAKS_EXECUTION_ERROR',message:String(error?.message ?? error).slice(0,1024)}; }

export class StreaksAdapter {
  constructor({runner = runShortcutFile, clock = () => new Date(), timeout = 20000} = {}) {
    if (!Number.isInteger(timeout) || timeout < 100 || timeout > 120000) fail('Invalid shortcut timeout');
    this.runner = runner; this.clock = clock; this.timeout = timeout; this.locks = new Map();
  }
  capabilities(binding) {
    const result = {provider:'streaks',read:false,complete:false,history:false,today_only:true,stable_task_id:false,
      pause:false,resume:false,create:false,edit:false,notes:false,timer:false,health:false,lifecycle_read:false,reasons:{}};
    for (const action of ['read','complete','history']) {
      try { const s = shortcutSpec(binding,action); result[action] = true; if (action === 'complete') result.today_only = s.date === 'today'; }
      catch(error) { result.reasons[action] = error.message; }
    }
    result.complete = result.complete && result.read;
    if (result.complete) result.today_only = binding.shortcuts.complete.date === 'today' || binding.shortcuts.read.date === 'today';
    result.stable_task_id = result.read && typeof binding.target.task_id === 'string';
    // These flags describe fields validated during setup, not claimed Streaks APIs.
    result.lifecycle_read = result.read && binding.shortcuts.read.lifecycle_verified === true;
    return result;
  }
  async probe({signal} = {}) {
    try {
      const {stdout} = await this.runner('/usr/bin/shortcuts',['list'],{signal,timeout:this.timeout,maxBuffer:1024*1024,encoding:'utf8'});
      return {available:true,shortcuts:String(stdout).split(/\r?\n/).map(s=>s.trim()).filter(Boolean),observed_at:new Date(this.clock()).toISOString(),
        note:'Listing confirms shortcut names only; it does not verify Streaks task actions, output protocols or permissions.'};
    } catch(error) { return {available:false,shortcuts:[],error:sanitizedError(error),observed_at:new Date(this.clock()).toISOString()}; }
  }
  assertDay(binding, spec, day) {
    validDay(day);
    if (spec.date === 'today' && habitDay(this.clock(),binding.timezone,binding.day_start) !== day) fail('Shortcut only supports the current habit day; the original date was retained and no write was sent','STREAKS_DATE_UNSUPPORTED');
  }
  async run(binding, action, payload, signal) {
    const s = shortcutSpec(binding,action);
    signal?.throwIfAborted();
    const dir = await mkdtemp(join(tmpdir(),'dsh-habit-streaks-'));
    try {
      const args = ['run',s.name];
      if (s.input === 'json-v1') {
        const input = join(dir,'input.txt');
        await writeFile(input,JSON.stringify({version:1,action,...payload,...(binding.target.task_id?{task_id:binding.target.task_id}:{})}),{mode:0o600});
        args.push('-i',input);
      }
      const output = join(dir,s.output === 'csv-v1' ? 'output.csv' : 'output');
      if (s.output !== 'none') args.push('-o',output);
      // No shell, model command, environment override or arbitrary executable.
      await this.runner('/usr/bin/shortcuts',args,{signal,timeout:this.timeout,maxBuffer:1024*1024,encoding:'utf8'});
      if (s.output === 'none') return null;
      const raw = await readFile(output,'utf8');
      if (Buffer.byteLength(raw) > 8*1024*1024) fail('Shortcut output exceeds the allowed size');
      return s.output === 'json-v1' ? JSON.parse(raw) : raw;
    } finally { await rm(dir,{recursive:true,force:true}); }
  }
  observation(binding, raw, day) {
    const {task,fingerprint} = expected(binding);
    if (!raw || raw.day !== day || !STATUSES.has(raw.status)) fail('Readback lacks a valid date/status','STREAKS_INVALID_EVIDENCE');
    // The descriptor must come from actual Streaks task fields, not a literal success stub.
    const actual = descriptor(raw.task);
    if (task.task_id && actual.task_id !== task.task_id) fail('The shortcut read another Streaks task','STREAKS_TARGET_MISMATCH');
    if (fingerprintTask(actual) !== fingerprint) fail('Streaks task configuration changed; rebind before writing','STREAKS_BINDING_CHANGED');
    return {provider:'streaks',source:'app_observation',status:raw.status,day,task_id:actual.task_id,
      fingerprint,task:actual,observed_at:new Date(this.clock()).toISOString(),
      lifecycle:raw.status === 'paused' || raw.status === 'archived' ? raw.status : 'unknown'};
  }
  async read(binding, {day = habitDay(this.clock(),binding?.timezone,binding?.day_start),signal} = {}) {
    const spec = shortcutSpec(binding,'read'); this.assertDay(binding,spec,day);
    const raw = await this.run(binding,'read',{day},signal);
    return this.observation(binding,raw,day);
  }
  async complete(binding, {day = habitDay(this.clock(),binding?.timezone,binding?.day_start),signal} = {}) {
    let key;
    try { key = expected(binding).fingerprint; } catch(error) { return {status:'failed',dispatched:false,error:sanitizedError(error)}; }
    const previous = this.locks.get(key) ?? Promise.resolve();
    const pending = previous.catch(()=>{}).then(()=>this.completeLocked(binding,{day,signal}));
    this.locks.set(key,pending);
    try { return await pending; } finally { if (this.locks.get(key) === pending) this.locks.delete(key); }
  }
  async completeLocked(binding,{day,signal}) {
    let before; let dispatched = false;
    try {
      const spec = shortcutSpec(binding,'complete'); this.assertDay(binding,spec,day);
      before = await this.read(binding,{day,signal});
      if (before.status === 'complete') return {status:'applied',dispatched:false,already_complete:true,before,after:before};
      if (before.status !== 'incomplete') fail('Task is paused, archived or unknown; completion was not sent','STREAKS_STATE_UNCONFIRMED');
      signal?.throwIfAborted(); this.assertDay(binding,spec,day);
      // The persisted operation in core must already pin date, plan and this binding.
      // From this point a failure can have had a side effect: never automatically retry.
      dispatched = true;
      await this.run(binding,'complete',{day},signal);
      const after = await this.read(binding,{day,signal});
      if (after.status === 'complete') return {status:'applied',dispatched,before,after};
      return {status:'unknown',dispatched,before,after,error:{code:'STREAKS_READBACK_UNCONFIRMED',message:'The shortcut finished, but completion is not yet observed. It may be awaiting iCloud sync; do not resend.'}};
    } catch(error) { return {status:dispatched ? 'unknown' : 'failed',dispatched,before,error:sanitizedError(error)}; }
  }
  async history(binding,{start,end,signal} = {}) {
    validDay(start);validDay(end); if (start > end) fail('History start must not be after end');
    const spec = shortcutSpec(binding,'history');
    const rows = parseCSV(await this.run(binding,'history',{start,end},signal));
    const required = Object.values(spec.columns);
    if (!rows.length || required.some(header => !rows[0].includes(header))) fail('CSV headers do not match the verified export schema','STREAKS_INVALID_CSV');
    const headers = rows.shift(); const result = []; const {task,fingerprint} = expected(binding);
    for (const fields of rows) {
      if (fields.length !== headers.length) fail('Inconsistent CSV row length','STREAKS_INVALID_CSV');
      const row = Object.fromEntries(headers.map((h,i)=>[h,fields[i]]));
      if (spec.columns.task_id) {
        if (!task.task_id) fail('The configured CSV task ID requires a verified stable binding ID');
        if (row[spec.columns.task_id] !== task.task_id) continue;
      } else if (row[spec.columns.name] !== task.name) continue;
      const day = validDay(row[spec.columns.day]);
      if (day < start || day > end) continue;
      const status = spec.statuses[row[spec.columns.status]];
      if (!HISTORY_STATUSES.has(status)) fail('Unrecognized CSV status; update the verified mapping','STREAKS_INVALID_CSV');
      if (result.some(r=>r.day === day)) fail('Ambiguous duplicate task/date in CSV; use a stable task ID or export only the bound task','STREAKS_AMBIGUOUS_CSV');
      result.push({day,status,task_id:task.task_id,fingerprint});
    }
    return {provider:'streaks',source:'app_csv_export',start,end,observed_at:new Date(this.clock()).toISOString(),records:result,
      note:'No row or an unavailable export is unknown, not proof that the habit was missed.'};
  }
}

// RFC 4180-style CSV, including BOM, CRLF, quoted commas, escaped quotes and newlines.
export function parseCSV(input) {
  const source = String(input).replace(/^\uFEFF/,''); const rows = []; let row = [], field = '', quoted = false, closed = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c === '"') { if (source[i+1] === '"') { field += '"'; i++; } else { quoted = false; closed = true; } }
      else field += c;
    } else if (c === '"') { if (field || closed) fail('Malformed quoted CSV field','STREAKS_INVALID_CSV'); quoted = true; }
    else if (c === ',') { row.push(field); field = ''; closed = false; }
    else if (c === '\r' || c === '\n') {
      if (c === '\r' && source[i+1] === '\n') i++;
      row.push(field); if (row.some(v=>v !== '')) rows.push(row); row=[];field='';closed=false;
    } else { if (closed) fail('Characters after quoted CSV field','STREAKS_INVALID_CSV'); field += c; }
  }
  if (quoted) fail('Unterminated quoted CSV field','STREAKS_INVALID_CSV');
  if (field || row.length || closed) {row.push(field); if(row.some(v=>v !== '')) rows.push(row);}
  if (rows.length && new Set(rows[0]).size !== rows[0].length) fail('Duplicate CSV headers','STREAKS_INVALID_CSV');
  return rows;
}
