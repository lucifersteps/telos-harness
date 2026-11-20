"""Module-owned intents sharing the existing event journal, timer and outbox."""
import hashlib
import json


class FeatureStore:
    def feature_schedule(self, session, request):
        from proactive import absolute_time, prompt
        config, revision, paused = self.sync()
        feature = request['feature_id']
        if feature not in config['modules'] or not config['modules'][feature]['enabled']:
            raise ValueError('主动消息模块未启用。')
        if not config['enabled'] or config['session'] != session or paused > self.now():
            raise ValueError('当前会话的主动消息未开启或已暂停。')
        if set(request) != {'feature_id','event_id','habit_id','plan_version','due_at','reason','owner_key','session_id'}:
            raise ValueError('无效的模块回访。')
        if request['session_id'] != session or any(not isinstance(request[k],str) or not request[k] or len(request[k])>1024 for k in ('event_id','habit_id','owner_key')):
            raise ValueError('无效的回访身份。')
        if type(request['plan_version']) is not int or request['plan_version'] < 1:
            raise ValueError('无效的计划版本。')
        prompt(request['reason']); due = absolute_time(request['due_at'])
        key = hashlib.sha256(('feature\0'+feature+'\0'+session+'\0'+request['owner_key']+'\0'+request['event_id']).encode()).hexdigest()
        encoded = json.dumps(request,sort_keys=True,ensure_ascii=False)
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            old = db.execute('SELECT * FROM proactive_events WHERE id=?',(key,)).fetchone()
            if old:
                if old['feature_payload'] != encoded:raise ValueError('同一回访不能绑定不同参数。')
                return dict(old)
            if due <= self.now():raise ValueError('回访时间必须在未来。')
            db.execute("INSERT INTO proactive_events(id,session,revision,kind,due,expires,prompt,state,created,feature_id,feature_payload) VALUES(?,?,?,'followup',?,?,?,'planned',?,?,?)",
                (key,session,revision,due,due+7200,request['reason'],self.now(),feature,encoded))
            return dict(db.execute('SELECT * FROM proactive_events WHERE id=?',(key,)).fetchone())

    def feature_list(self, feature):
        with self.db() as db:
            return [dict(r) for r in db.execute('SELECT * FROM proactive_events WHERE feature_id=? ORDER BY due,id',(feature,))]

    def feature_cancel(self, feature, event_id):
        with self.db() as db:
            result=db.execute("UPDATE proactive_events SET state='cancelled',detail='所属模块取消回访' WHERE id=? AND feature_id=? AND state IN ('planned','running','queued')",(event_id,feature))
            return {'cancelled':bool(result.rowcount)}

    def feature_defer(self, feature, event_id, reason='用户消息优先，回访稍后执行'):
        with self.db() as db:
            result=db.execute("UPDATE proactive_events SET state='planned',input_id=NULL,task_id=NULL,checked_at=NULL,dispatch_generation=dispatch_generation+1,retry_after=?,detail=? WHERE id=? AND feature_id=? AND state IN ('planned','running') AND message IS NULL",(self.now()+30,reason,event_id,feature))
            return {'deferred':bool(result.rowcount)}
