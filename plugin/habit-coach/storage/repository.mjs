import {DatabaseSync} from 'node:sqlite';
import {mkdirSync, chmodSync} from 'node:fs';
import {dirname} from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {habitDay, validDay} from '../core/time.mjs';
import {validateCoach} from '../core/methods.mjs';

export const SCHEMA_VERSION = 2;
const parse = value => value ? JSON.parse(value) : null;
const clone = value => JSON.parse(JSON.stringify(value));
const hash = value => createHash('sha256').update(value).digest('hex');
const TABLES = ['habits','plan_revisions','coach_state','coaching_events','external_operations','followup_intents','streaks_actions'];
const nonempty = (s, field) => { if (typeof s !== 'string' || !s.trim() || s.length > 8192) throw new Error(`INVALID_${field}`); return s; };

function acquireProcessLock(path) {
  // An empty SQLite lock file gives us a real OS process lock. No PID/mtime race,
  // heartbeat, lock-file deletion or stale lock stealing is needed after a crash.
  const lock=new DatabaseSync(`${path}.lock`);
  try {
    chmodSync(`${path}.lock`,0o600);
    lock.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE;');
    return lock;
  } catch(error) {
    lock.close();
    throw new Error('DATABASE_IN_USE: stop the other habit-coach process before opening this database.',{cause:error});
  }
}

/** Single local database; completion observations are receipts, never an alternate habit ledger. */
export class Repository {
  constructor({path, now = () => new Date()}) {
    this.now = now;
    this.transactionDepth=0; this.transactionSequence=0;
    if (path !== ':memory:') mkdirSync(dirname(path), {recursive:true, mode:0o700});
    this.lock=path===':memory:'?null:acquireProcessLock(path);
    try {
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') chmodSync(path,0o600);
    this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;');
    const version = this.db.prepare('PRAGMA user_version').get().user_version;
    if (version > SCHEMA_VERSION) throw new Error('SCHEMA_TOO_NEW');
    if (!version) this.db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE habits (habit_id TEXT PRIMARY KEY, owner_key TEXT NOT NULL, lifecycle TEXT NOT NULL CHECK(lifecycle IN ('active','paused','archived')), payload TEXT NOT NULL);
      CREATE UNIQUE INDEX single_primary ON habits(owner_key) WHERE lifecycle!='archived';
      CREATE TABLE plan_revisions (habit_id TEXT NOT NULL REFERENCES habits, version INTEGER NOT NULL, owner_key TEXT NOT NULL, source_key TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(habit_id,version), UNIQUE(habit_id,source_key));
      CREATE TABLE coach_state (habit_id TEXT PRIMARY KEY REFERENCES habits, owner_key TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE coaching_events (event_id TEXT PRIMARY KEY, habit_id TEXT NOT NULL REFERENCES habits, owner_key TEXT NOT NULL, source_key TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(habit_id,source_key));
      CREATE TABLE external_operations (operation_id TEXT PRIMARY KEY, habit_id TEXT NOT NULL REFERENCES habits, owner_key TEXT NOT NULL, dedup_key TEXT UNIQUE NOT NULL, status TEXT NOT NULL CHECK(status IN ('prepared','running','applied','failed','unknown')), payload TEXT NOT NULL);
      CREATE INDEX operation_habit ON external_operations(habit_id,status);
      CREATE TABLE followup_intents (intent_id TEXT PRIMARY KEY, habit_id TEXT NOT NULL REFERENCES habits, owner_key TEXT NOT NULL, event_id TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(owner_key,event_id));
      PRAGMA user_version=1; COMMIT;`);
    // v2 changes only the cardinality constraint. Existing payloads, IDs,
    // plans, receipts and history remain byte-for-byte intact.
    if(version<2)this.db.exec('BEGIN IMMEDIATE; DROP INDEX IF EXISTS single_primary; PRAGMA user_version=2; COMMIT;');
    this.db.exec(`CREATE TABLE IF NOT EXISTS streaks_actions (
      receipt TEXT PRIMARY KEY, owner_key TEXT NOT NULL, task_id TEXT NOT NULL,
      action TEXT NOT NULL, day TEXT NOT NULL, content_hash TEXT NOT NULL,
      state TEXT NOT NULL, expected TEXT NOT NULL, before_digest TEXT NOT NULL)`);
    // A process may have died after dispatch. Never treat its unfinished write as safely retryable.
    for (const row of this.db.prepare("SELECT * FROM external_operations WHERE status='running'").all()) {
      const op = parse(row.payload); op.status='unknown'; op.error='PROCESS_INTERRUPTED'; op.updated_at=this.timestamp();
      this.db.prepare('UPDATE external_operations SET status=?,payload=? WHERE operation_id=?').run(op.status,JSON.stringify(op),op.operation_id);
    }
    } catch(error) { this.db?.close(); this.lock?.close(); throw error; }
  }
  timestamp() { return new Date(this.now()).toISOString(); }
  close() { if(this.closed)return; this.closed=true; try {this.db.close();} finally {this.lock?.close();} }
  transaction(fn) {
    const nested=this.transactionDepth>0,point=`habit_tx_${++this.transactionSequence}`;
    this.db.exec(nested?`SAVEPOINT ${point}`:'BEGIN IMMEDIATE'); this.transactionDepth++;
    try { const result=fn(); this.db.exec(nested?`RELEASE ${point}`:'COMMIT'); return result; }
    catch(error) { this.db.exec(nested?`ROLLBACK TO ${point}`:'ROLLBACK'); if(nested)this.db.exec(`RELEASE ${point}`); throw error; }
    finally {this.transactionDepth--;}
  }
  claimOwner(ownerKey) {
    nonempty(ownerKey,'OWNER');
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT value FROM metadata WHERE key='dataset_owner'").get()?.value;
      if (existing && existing !== ownerKey) throw new Error('OWNER_NOT_AUTHORIZED');
      if (!existing) this.db.prepare('INSERT INTO metadata VALUES (?,?)').run('dataset_owner',ownerKey);
      return ownerKey;
    });
  }
  assertOwner(ownerKey) {
    nonempty(ownerKey,'OWNER');
    const owner = this.db.prepare("SELECT value FROM metadata WHERE key='dataset_owner'").get()?.value;
    if (owner !== ownerKey) throw new Error('OWNER_NOT_AUTHORIZED');
  }
  current(ownerKey) {
    const habits=this.listHabits(ownerKey);
    return habits.length===1?habits[0]:null;
  }
  listHabits(ownerKey) {
    this.assertOwner(ownerKey);
    return this.db.prepare("SELECT payload FROM habits WHERE owner_key=? AND lifecycle!='archived' ORDER BY rowid").all(ownerKey).map(row=>parse(row.payload));
  }
  namedHabit(ownerKey,name) {
    const matches=this.listHabits(ownerKey).filter(h=>h.name===name);
    if(matches.length>1)throw new Error('AMBIGUOUS_HABIT: provide habit_id');
    return matches[0]??null;
  }
  getHabit(ownerKey,id) {
    this.assertOwner(ownerKey);
    const result = parse(this.db.prepare('SELECT payload FROM habits WHERE habit_id=? AND owner_key=?').get(id,ownerKey)?.payload);
    if (!result) throw new Error('HABIT_NOT_FOUND');
    return result;
  }
  sourceHabit(ownerKey,sourceEventId) {
    this.assertOwner(ownerKey);
    const found=new Set();
    for(const table of ['plan_revisions','coaching_events','external_operations']) {
      for(const row of this.db.prepare(`SELECT habit_id FROM ${table} WHERE owner_key=? AND json_extract(payload,'$.source_event_id')=?`).all(ownerKey,sourceEventId)) found.add(row.habit_id);
    }
    if(found.size>1) throw new Error('SOURCE_EVENT_TARGET_CONFLICT');
    return [...found][0]??null;
  }
  assertSourceHabit(ownerKey,id,sourceEventId) {
    const bound=this.sourceHabit(ownerKey,sourceEventId);
    if(bound&&bound!==id) throw new Error('SOURCE_EVENT_TARGET_CONFLICT');
  }
  saveHabit(habit) {
    this.db.prepare('UPDATE habits SET lifecycle=?,payload=? WHERE habit_id=? AND owner_key=?')
      .run(habit.lifecycle,JSON.stringify(habit),habit.habit_id,habit.owner_key);
    return clone(habit);
  }
  createHabit(ownerKey,{habit_id=randomUUID(),name,timezone='Asia/Shanghai',day_start='00:00'}) {
    this.assertOwner(ownerKey); nonempty(name,'HABIT_NAME'); habitDay(this.now(),timezone,day_start);
    return this.transaction(() => {
      if (this.namedHabit(ownerKey,name)) throw new Error('HABIT_ALREADY_EXISTS');
      const habit={habit_id,owner_key:ownerKey,name,lifecycle:'active',timezone,day_start,onboarding:{},provider_binding:null,binding_version:0,current_plan_version:null,sync_status:'unbound',created_at:this.timestamp(),updated_at:this.timestamp()};
      this.db.prepare('INSERT INTO habits VALUES (?,?,?,?)').run(habit_id,ownerKey,habit.lifecycle,JSON.stringify(habit));
      const state={phase:'discovering',current_focus:'direction',missing_information:[],pending_question:null,hypotheses:[],next_step:null,last_review:null};
      this.db.prepare('INSERT INTO coach_state VALUES (?,?,?)').run(habit_id,ownerKey,JSON.stringify(state));
      return clone(habit);
    });
  }
  setBinding(ownerKey,id,binding) {
    const habit=this.getHabit(ownerKey,id);
    const safe=clone(binding); // Adapter validates executable names and task identity before this configuration operation.
    if (!safe || typeof safe !== 'object' || safe.version !== 1) throw new Error('INVALID_BINDING');
    if (safe.timezone && safe.timezone !== habit.timezone || safe.day_start && safe.day_start !== habit.day_start) throw new Error('BINDING_DAY_BOUNDARY_MISMATCH');
    habit.provider_binding=safe;
    if(!(habit.management_binding?.task_id===safe.target?.task_id&&habit.management_binding?.name===safe.target?.name&&habit.management_binding?.schedule?.kind==='daily'&&safe.target?.frequency==='daily'))habit.management_binding=null;
    habit.binding_version++; habit.sync_status='binding_requires_observation'; habit.updated_at=this.timestamp();
    return this.saveHabit(habit);
  }
  setManagementBinding(ownerKey,id,task,{selected=false}={}) {
    const habit=this.getHabit(ownerKey,id);
    const wasSelected=habit.management_binding?.task_id===task.task_id&&habit.management_binding?.selected_existing===true;
    habit.management_binding={...clone(task),...(selected||wasSelected?{selected_existing:true}:{}),observed_at:this.timestamp()};
    habit.name=task.name;
    habit.onboarding={...habit.onboarding,streaks_task_exists:'yes',streaks_task_name:task.name,binding_deferred:false};
    // Changing App configuration invalidates any previously verified fixed-target shortcuts.
    habit.provider_binding=null;habit.binding_version++;
    habit.sync_status='task_config_observed';habit.updated_at=this.timestamp();
    this.invalidateFollowups(ownerKey,id,'app_configuration_changed');
    return this.saveHabit(habit);
  }
  detachDeletedTask(ownerKey,id) {
    const habit=this.getHabit(ownerKey,id);
    habit.management_binding=null;habit.provider_binding=null;habit.binding_version++;
    habit.lifecycle='paused';habit.sync_status='task_deleted';habit.updated_at=this.timestamp();
    habit.onboarding={...habit.onboarding,streaks_task_exists:'no',binding_deferred:true};
    this.invalidateFollowups(ownerKey,id,'streaks_task_deleted');
    return this.saveHabit(habit);
  }
  updateOnboarding(ownerKey,id,{name,answers={}}={}) {
    return this.transaction(()=>{
      const habit=this.getHabit(ownerKey,id);
      const allowed=new Set(['streaks_task_exists','streaks_task_name','day_start','day_start_confirmed','binding_deferred']);
      for(const key of Object.keys(answers))if(!allowed.has(key))throw new Error(`INVALID_SETUP_FIELD: ${key}`);
      if(answers.streaks_task_exists!==undefined&&!['yes','no','unsure'].includes(answers.streaks_task_exists))throw new Error('INVALID_TASK_EXISTENCE');
      if(answers.streaks_task_name!==undefined)nonempty(answers.streaks_task_name,'TASK_NAME');
      if(answers.day_start_confirmed!==undefined&&typeof answers.day_start_confirmed!=='boolean')throw new Error('INVALID_DAY_START_CONFIRMATION');
      if(answers.binding_deferred!==undefined&&typeof answers.binding_deferred!=='boolean')throw new Error('INVALID_BINDING_DEFERRAL');
      const bound=habit.provider_binding||habit.management_binding;
      const boundName=habit.provider_binding?.target?.name??habit.management_binding?.name;
      const targetChanged=bound&&(
        answers.streaks_task_exists!==undefined&&answers.streaks_task_exists!=='yes'||
        answers.streaks_task_name!==undefined&&answers.streaks_task_name!==boundName);
      if(targetChanged) {
        // A user's changed target is not permission to keep writing the previous
        // App task. Detach locally; frozen operation receipts retain their target.
        habit.provider_binding=null;habit.management_binding=null;habit.binding_version++;habit.sync_status='rebind_required';
        this.invalidateFollowups(ownerKey,id,'streaks_target_changed');
      }
      if(name!==undefined) {
        nonempty(name,'HABIT_NAME');
        if((habit.provider_binding||habit.management_binding)&&name!==habit.name)throw new Error('HABIT_NAME_CHANGE_REQUIRES_REBINDING');
        habit.name=name;
      }
      if(answers.day_start!==undefined) {
        habitDay(this.now(),habit.timezone,answers.day_start);
        if(answers.day_start!==habit.day_start) {
          if(habit.provider_binding)throw new Error('DAY_START_CHANGE_REQUIRES_REBINDING');
          if(this.listOperations(ownerKey,id).some(op=>['prepared','running','unknown'].includes(op.status)))throw new Error('PENDING_OPERATIONS_BLOCK_DAY_START_CHANGE');
          habit.day_start=answers.day_start;
          this.invalidateFollowups(ownerKey,id,'day_start_changed');
        }
      }
      habit.onboarding={...(habit.onboarding??{}),...clone(answers)};
      // Changing the day boundary must be confirmed again unless this same user
      // response explicitly confirmed the new value.
      if(answers.day_start!==undefined&&answers.day_start_confirmed===undefined)habit.onboarding.day_start_confirmed=false;
      habit.updated_at=this.timestamp();return this.saveHabit(habit);
    });
  }
  getPlans(ownerKey,id) {
    this.getHabit(ownerKey,id);
    return this.db.prepare('SELECT payload FROM plan_revisions WHERE habit_id=? AND owner_key=? ORDER BY version').all(id,ownerKey).map(row=>parse(row.payload));
  }
  getCoach(ownerKey,id) {
    this.getHabit(ownerKey,id);
    return parse(this.db.prepare('SELECT payload FROM coach_state WHERE habit_id=? AND owner_key=?').get(id,ownerKey)?.payload);
  }
  savePlan(ownerKey,id,{plan,accepted=false,source_event_id,session_id}) {
    nonempty(source_event_id,'SOURCE_EVENT');
    if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new Error('INVALID_PLAN');
    const safe=clone(plan), sourceKey=`${source_event_id}:${accepted?'accepted':'proposal'}`;
    return this.transaction(() => {
      const habit=this.getHabit(ownerKey,id);
      this.assertSourceHabit(ownerKey,id,source_event_id);
      const prior=parse(this.db.prepare('SELECT payload FROM plan_revisions WHERE habit_id=? AND source_key=?').get(id,sourceKey)?.payload);
      if (prior) { if (JSON.stringify(prior.plan)!==JSON.stringify(safe)) throw new Error('SOURCE_EVENT_PLAN_CONFLICT'); return prior; }
      const version=(this.db.prepare('SELECT MAX(version) AS n FROM plan_revisions WHERE habit_id=?').get(id).n??0)+1;
      const result={habit_id:id,version,owner_key:ownerKey,plan:safe,accepted:Boolean(accepted),source_event_id,session_id:session_id??null,created_at:this.timestamp(),accepted_at:accepted?this.timestamp():null,effective_at:accepted?this.timestamp():null};
      this.db.prepare('INSERT INTO plan_revisions VALUES (?,?,?,?,?)').run(id,version,ownerKey,sourceKey,JSON.stringify(result));
      if (accepted) {
        habit.current_plan_version=version; habit.sync_status=habit.provider_binding?'plan_not_verified_in_app':'unbound'; habit.updated_at=this.timestamp(); this.saveHabit(habit);
        this.invalidateFollowups(ownerKey,id,'plan_changed');
      }
      return result;
    });
  }
  updateCoach(ownerKey,id,patch,source={}) {
    validateCoach(patch);
    const habit=this.getHabit(ownerKey,id), prior=this.getCoach(ownerKey,id);
    const next={...prior,...clone(patch),source_session_id:source.session_id??prior.source_session_id??null,source_event_id:source.source_event_id??prior.source_event_id??null,updated_at:this.timestamp()};
    // Advancing beyond planning requires a user-accepted plan and actual trial evidence.
    if (['trial','practicing','maintaining'].includes(next.phase) && !habit.current_plan_version) throw new Error('ACCEPTED_PLAN_REQUIRED');
    if (['practicing','maintaining'].includes(next.phase) && !this.events(ownerKey,id,100000).some(e=>e.kind==='user_report' && e.data?.attempted===true)) throw new Error('REAL_TRIAL_REQUIRED');
    this.db.prepare('UPDATE coach_state SET payload=? WHERE habit_id=? AND owner_key=?').run(JSON.stringify(next),id,ownerKey);
    return clone(next);
  }
  appendEvent(ownerKey,id,event) {
    this.getHabit(ownerKey,id); nonempty(event.source_event_id,'SOURCE_EVENT');
    this.assertSourceHabit(ownerKey,id,event.source_event_id);
    const kind=event.kind??'user_report';
    if (!['user_report','app_observation','decision','hypothesis'].includes(kind)) throw new Error('INVALID_EVENT_KIND');
    const sourceKey=`${event.source_event_id}:${kind}`;
    const prior=parse(this.db.prepare('SELECT payload FROM coaching_events WHERE habit_id=? AND source_key=?').get(id,sourceKey)?.payload);
    if (prior) return prior;
    const result={...clone(event),event_id:randomUUID(),habit_id:id,owner_key:ownerKey,kind,plan_version:this.getHabit(ownerKey,id).current_plan_version,occurred_at:event.occurred_at??this.timestamp(),recorded_at:this.timestamp()};
    this.db.prepare('INSERT INTO coaching_events VALUES (?,?,?,?,?)').run(result.event_id,id,ownerKey,sourceKey,JSON.stringify(result));
    return result;
  }
  events(ownerKey,id,limit=20) {
    this.getHabit(ownerKey,id);
    return this.db.prepare('SELECT payload FROM coaching_events WHERE habit_id=? AND owner_key=? ORDER BY rowid DESC LIMIT ?').all(id,ownerKey,limit).map(row=>parse(row.payload));
  }
  prepareOperation(ownerKey,id,{source_event_id,action,day,params={}}) {
    nonempty(source_event_id,'SOURCE_EVENT'); nonempty(action,'ACTION');
    if(!['complete','native_complete','streaks_create','streaks_update','streaks_delete'].includes(action))throw new Error('UNSUPPORTED_OPERATION_ACTION');
    // Do not include recomputed "today", mutable model intent or tool call id in this lookup.
    const dedupKey=hash(JSON.stringify([ownerKey,id,source_event_id,action]));
    return this.transaction(() => {
      const habit=this.getHabit(ownerKey,id);
      this.assertSourceHabit(ownerKey,id,source_event_id);
      const existing=parse(this.db.prepare('SELECT payload FROM external_operations WHERE dedup_key=?').get(dedupKey)?.payload);
      if (existing) return existing;
      const taskId=params.task_id??(action==='complete'?habit.provider_binding?.task_id:habit.management_binding?.task_id);
      if(taskId&&this.db.prepare("SELECT 1 FROM streaks_actions WHERE owner_key=? AND task_id=? AND state='unknown'").get(ownerKey,taskId))throw new Error('PREVIOUS_STREAKS_WRITE_UNCONFIRMED');
      if (habit.lifecycle!=='active') throw new Error('HABIT_NOT_ACTIVE');
      if (action==='complete'&&!habit.current_plan_version) throw new Error('ACCEPTED_PLAN_REQUIRED');
      if (action==='complete'&&!habit.provider_binding) throw new Error('STREAKS_BINDING_REQUIRED');
      const pinnedDay=day??habitDay(this.now(),habit.timezone,habit.day_start);
      if (!validDay(pinnedDay)) throw new Error('INVALID_HABIT_DAY');
      const result={operation_id:randomUUID(),habit_id:id,owner_key:ownerKey,dedup_key:dedupKey,source_event_id,action,day:pinnedDay,plan_version:habit.current_plan_version,binding_version:habit.binding_version,binding:clone(action==='complete'?habit.provider_binding:(habit.management_binding??null)),params:clone(params),status:'prepared',before:null,after:null,error:null,created_at:this.timestamp(),updated_at:this.timestamp()};
      this.db.prepare('INSERT INTO external_operations VALUES (?,?,?,?,?,?)').run(result.operation_id,id,ownerKey,dedupKey,result.status,JSON.stringify(result));
      return result;
    });
  }
  getOperation(ownerKey,id) {
    this.assertOwner(ownerKey);
    const op=parse(this.db.prepare('SELECT payload FROM external_operations WHERE operation_id=? AND owner_key=?').get(id,ownerKey)?.payload);
    if (!op) throw new Error('OPERATION_NOT_FOUND');
    return op;
  }
  updateOperation(ownerKey,id,patch,{expectedStatus}={}) {
    const op=this.getOperation(ownerKey,id);
    const allowed=new Set(['status','before','after','error','dispatched','reconciled_at']);
    for(const key of Object.keys(patch)) if(!allowed.has(key)) throw new Error(`IMMUTABLE_OPERATION_FIELD: ${key}`);
    const transitions={prepared:['running','failed','unknown'],running:['applied','failed','unknown'],unknown:['applied','unknown'],failed:['failed'],applied:['applied']};
    if(patch.status && !transitions[op.status].includes(patch.status)) throw new Error('INVALID_OPERATION_TRANSITION');
    const next={...op,...clone(patch),updated_at:this.timestamp()};
    const result=this.db.prepare('UPDATE external_operations SET status=?,payload=? WHERE operation_id=? AND owner_key=? AND status=?')
      .run(next.status,JSON.stringify(next),id,ownerKey,expectedStatus??op.status);
    if (!result.changes) throw new Error('OPERATION_CONCURRENTLY_CLAIMED');
    return next;
  }
  listOperations(ownerKey,id) {
    this.getHabit(ownerKey,id);
    return this.db.prepare('SELECT payload FROM external_operations WHERE habit_id=? AND owner_key=? ORDER BY rowid').all(id,ownerKey).map(row=>parse(row.payload));
  }
  createFollowup(ownerKey,id,data) {
    const habit=this.getHabit(ownerKey,id); nonempty(data.event_id,'EVENT_ID'); nonempty(data.target_session_id,'SESSION'); nonempty(data.reason,'REASON');
    if (!Number.isFinite(Date.parse(data.due_at))) throw new Error('INVALID_DUE_AT');
    const existing=parse(this.db.prepare('SELECT payload FROM followup_intents WHERE owner_key=? AND event_id=?').get(ownerKey,data.event_id)?.payload);
    if (existing) { if(existing.habit_id!==id) throw new Error('FOLLOWUP_EVENT_CONFLICT'); return existing; }
    if(habit.lifecycle!=='active'||!habit.current_plan_version) throw new Error('ACTIVE_PLAN_REQUIRED');
    const result={...clone(data),intent_id:data.intent_id??randomUUID(),owner_key:ownerKey,habit_id:id,feature_id:data.feature_id??'habit-coach',plan_version:habit.current_plan_version,host_task_id:data.host_task_id??null,status:'prepared',created_at:this.timestamp(),updated_at:this.timestamp()};
    this.db.prepare('INSERT INTO followup_intents VALUES (?,?,?,?,?,?)').run(result.intent_id,id,ownerKey,result.event_id,result.status,JSON.stringify(result));
    return result;
  }
  getFollowup(ownerKey,id) {
    this.assertOwner(ownerKey);
    const result=parse(this.db.prepare('SELECT payload FROM followup_intents WHERE intent_id=? AND owner_key=?').get(id,ownerKey)?.payload);
    if (!result) throw new Error('FOLLOWUP_NOT_FOUND'); return result;
  }
  updateFollowup(ownerKey,id,patch) {
    const prior=this.getFollowup(ownerKey,id);
    const allowed=new Set(['status','host_task_id','error','invalidated_reason','dispatched_at','cancelled_at','processed_at','admission_source_event_id']);
    for(const key of Object.keys(patch)) if(!allowed.has(key)) throw new Error(`IMMUTABLE_FOLLOWUP_FIELD: ${key}`);
    const next={...prior,...clone(patch),updated_at:this.timestamp()};
    this.db.prepare('UPDATE followup_intents SET status=?,payload=? WHERE intent_id=? AND owner_key=?').run(next.status,JSON.stringify(next),id,ownerKey);
    return next;
  }
  listFollowups(ownerKey,id) {
    this.getHabit(ownerKey,id);
    return this.db.prepare('SELECT payload FROM followup_intents WHERE habit_id=? AND owner_key=? ORDER BY rowid').all(id,ownerKey).map(row=>parse(row.payload));
  }
  listAllFollowups() { return this.db.prepare('SELECT payload FROM followup_intents ORDER BY rowid').all().map(row=>parse(row.payload)); }
  invalidateFollowups(ownerKey,id,reason) {
    for(const item of this.listFollowups(ownerKey,id)) if(!['cancelled','invalidated','processed','expired'].includes(item.status))
      this.updateFollowup(ownerKey,item.intent_id,{status:'invalidated',invalidated_reason:reason});
  }
  setLifecycle(ownerKey,id,lifecycle) {
    if(!['active','paused','archived'].includes(lifecycle)) throw new Error('INVALID_LIFECYCLE');
    return this.transaction(() => {
      const habit=this.getHabit(ownerKey,id);
      if(habit.lifecycle==='archived'&&lifecycle!=='archived') throw new Error('ARCHIVED_HABIT');
      habit.lifecycle=lifecycle; habit.updated_at=this.timestamp();
      this.saveHabit(habit);
      if(lifecycle!=='active') this.invalidateFollowups(ownerKey,id,lifecycle);
      return habit;
    });
  }
  exportData(ownerKey) {
    if(ownerKey!==undefined) this.assertOwner(ownerKey);
    return this.transaction(() => ({schema_version:SCHEMA_VERSION,exported_at:this.timestamp(),dataset_owner:this.db.prepare("SELECT value FROM metadata WHERE key='dataset_owner'").get()?.value??null,tables:Object.fromEntries(TABLES.map(table=>[table,this.db.prepare(`SELECT * FROM ${table}${ownerKey===undefined?'':' WHERE owner_key=?'}`).all(...(ownerKey===undefined?[]:[ownerKey])).map(row=>({...row}))]))}));
  }
  importData(snapshot) {
    if(![1,SCHEMA_VERSION].includes(snapshot?.schema_version)||!snapshot.tables||!snapshot.dataset_owner) throw new Error('INCOMPATIBLE_BACKUP');
    return this.transaction(() => {
      if(this.db.prepare('SELECT COUNT(*) AS n FROM habits').get().n) throw new Error('RESTORE_REQUIRES_EMPTY_DATABASE');
      const existing=this.db.prepare("SELECT value FROM metadata WHERE key='dataset_owner'").get()?.value;
      if(existing && existing!==snapshot.dataset_owner) throw new Error('OWNER_NOT_AUTHORIZED');
      this.db.prepare('INSERT OR REPLACE INTO metadata VALUES (?,?)').run('dataset_owner',snapshot.dataset_owner);
      for(const table of TABLES) {
        if(table==='streaks_actions'&&snapshot.tables[table]===undefined)continue; // earlier v1 exports
        if(!Array.isArray(snapshot.tables[table])) throw new Error('INVALID_BACKUP_TABLE');
        const columns=this.db.prepare(`PRAGMA table_info(${table})`).all().map(row=>row.name);
        const insert=this.db.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(()=>'?').join(',')})`);
        for(const row of snapshot.tables[table]) {
          const payload=parse(row.payload);
          if(row.owner_key!==snapshot.dataset_owner||payload?.owner_key&&payload.owner_key!==snapshot.dataset_owner) throw new Error('BACKUP_OWNER_MISMATCH');
          insert.run(...columns.map(column=>row[column]));
        }
      }
      // Restoring a consistent snapshot does not restore the external process
      // which owned an in-flight operation. It must be reconciled, never replayed.
      for(const row of this.db.prepare("SELECT * FROM external_operations WHERE status='running'").all()) {
        const op=parse(row.payload);op.status='unknown';op.error='RESTORED_IN_FLIGHT_OPERATION';op.updated_at=this.timestamp();
        this.db.prepare('UPDATE external_operations SET status=?,payload=? WHERE operation_id=?').run(op.status,JSON.stringify(op),op.operation_id);
      }
      // Every foreign key has already been enforced by SQLite. Pending host task IDs
      // are preserved for explicit host reconciliation, never blindly recreated here.
      return {ok:true,schema_version:SCHEMA_VERSION};
    });
  }
}
