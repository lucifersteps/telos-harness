"""Module identity, recovery and per-feature invalidation, without external services."""
from datetime import datetime, timezone
import pytest
from proactive import ProactiveStore, validate
from settings import read_config, write_config
from test_proactive import configured


def feature(store, suffix='one'):
    now=store.now()
    return {'feature_id':'habit_coach','event_id':suffix,'habit_id':'reading','plan_version':1,
        'due_at':datetime.fromtimestamp(now+60,timezone.utc).isoformat(),'reason':'约定回访',
        'owner_key':'telos:'+'a'*64,'session_id':'wechat-test'}


def setup(root):
    store=configured(root,now=lambda:1800000000,heartbeat=True,fixed=False)
    config=read_config(root);config['proactive']['modules']['habit_coach']['enabled']=True
    write_config(root,config)
    store.sync()
    return store


def test_feature_idempotency_and_parameter_conflict(tmp_path):
    store=setup(tmp_path);request=feature(store)
    a=store.feature_schedule('wechat-test',request)
    assert store.feature_schedule('wechat-test',request)['id']==a['id']
    with pytest.raises(ValueError,match='不同参数'):
        store.feature_schedule('wechat-test',{**request,'reason':'another'})
    store.feature_cancel('checkin',a['id'])
    assert store.event(a['id'],'wechat-test')['state']=='planned'
    store.feature_cancel('habit_coach',a['id'])
    assert store.feature_schedule('wechat-test',request)['state']=='cancelled'


def test_goal_changes_leave_habit_intents_and_module_changes_leave_goal_events(tmp_path):
    store=setup(tmp_path);goals=[e['id'] for e in store.plan()]
    e=store.feature_schedule('wechat-test',feature(store))
    config=read_config(tmp_path);config['proactive']['policy']['enabled']=False;write_config(tmp_path,config)
    store.sync();assert store.event(e['id'],'wechat-test')['state']=='planned'
    assert store.eligible(e)
    config['proactive']['heartbeat']['interval_minutes']=45;write_config(tmp_path,config)
    store.sync();assert store.eligible(e)
    goals=[r['id'] for r in store.plan() if r['feature_id']=='checkin']
    config['proactive']['modules']['habit_coach']['enabled']=False;write_config(tmp_path,config)
    store.sync();assert store.event(e['id'],'wechat-test')['state']=='cancelled'
    assert goals==[r['id'] for r in store.plan() if r['feature_id']=='checkin']


def test_habit_context_does_not_receive_goal_policy_or_observation_window(tmp_path):
    store=setup(tmp_path);e=store.feature_schedule('wechat-test',feature(store))
    store.now=lambda:e['due'];store.bind_task(e['id'],'wechat-test','native')
    assert store.admit(e['id'],'wechat-test','native','input')['allowed']
    view=store.context('wechat-test',['input'])
    assert view['policy']['enabled'] is False
    assert view['events'][0]['notification_required'] is True
    assert 'observation_window' not in view['events'][0]
    assert view['events'][0]['feature_request']['habit_id']=='reading'


def test_global_pause_restart_and_disabled_module_do_not_revive_events(tmp_path):
    store=setup(tmp_path);e=store.feature_schedule('wechat-test',feature(store))
    store.control('wechat-test','pause');store.control('wechat-test','resume')
    restored=ProactiveStore(tmp_path,now=store.now)
    assert restored.event(e['id'],'wechat-test')['state']=='cancelled'
    assert not restored.eligible(e)


def test_human_deferral_rejects_old_wakeup_and_keeps_original_deadline(tmp_path):
    store=setup(tmp_path);e=store.feature_schedule('wechat-test',feature(store))
    store.now=lambda:e['due'];store.bind_task(e['id'],'wechat-test','old')
    assert store.admit(e['id'],'wechat-test','old','input')['allowed']
    assert store.feature_defer('habit_coach',e['id'])['deferred']
    store.bind_task(e['id'],'wechat-test','old',0)
    assert not store.admit(e['id'],'wechat-test','old','input')['allowed']
    row=store.event(e['id'],'wechat-test');assert row['expires']==e['expires'] and row['dispatch_generation']==1
    store.bind_task(e['id'],'wechat-test','new',1)
    assert not store.admit(e['id'],'wechat-test','new','new-input')['allowed']
    store.now=lambda:e['due']+30
    assert store.admit(e['id'],'wechat-test','new','new-input')['allowed']
    with store.db() as db:db.execute("UPDATE proactive_events SET state='queued',message='already queued' WHERE id=?",(e['id'],))
    assert not store.feature_defer('habit_coach',e['id'])['deferred']


def test_feature_outbox_rechecks_module_and_global_pause_before_transport(tmp_path):
    import asyncio
    from test_wechat_budget import Fixture
    async def run():
        f=Fixture(tmp_path);store=f.proactive
        config=read_config(tmp_path);config['proactive']['modules']['habit_coach']['enabled']=True;write_config(tmp_path,config)
        event=store.feature_schedule(f.session,feature(store));store.now=lambda:event['due']
        store.bind_task(event['id'],f.session,'native');assert store.admit(event['id'],f.session,'native','input')['allowed']
        allowed=True;checks=[]
        async def check(row):checks.append(row['id']);return allowed
        f.feature_delivery_allowed=check
        await f.notify_proactive(f.session,event['id'],'input','习惯回访')
        allowed=False
        await f.drain_scheduled();assert f.sent==[]
        assert store.event(event['id'],f.session)['state']=='queued'
        allowed=True;store.control(f.session,'pause')
        await f.drain_scheduled();assert f.sent==[]
        assert store.event(event['id'],f.session)['state']=='cancelled'
        assert len(checks)>=2
    asyncio.run(run())


def test_feature_and_goal_messages_share_budget_reservations(tmp_path):
    import asyncio
    from test_wechat_budget import Fixture
    async def run():
        f=Fixture(tmp_path,7);store=f.proactive
        config=read_config(tmp_path);config['proactive']['modules']['habit_coach']['enabled']=True;write_config(tmp_path,config)
        event=store.feature_schedule(f.session,feature(store));store.now=lambda:event['due']
        store.bind_task(event['id'],f.session,'native');assert store.admit(event['id'],f.session,'native','input')['allowed']
        async def check(row):return True
        f.feature_delivery_allowed=check
        await f.notify_proactive(f.session,event['id'],'input','习惯回访')
        # The queued habit message already reserves a bubble for all other modules.
        from wechat_budget import view
        goal=f.event()
        with f.business.db() as db:assert view(db,f.session,goal)['remaining']==2
        await f.drain_scheduled();assert f.sent==['习惯回访']
        result=await f.admit(goal)
        assert result['allowed'] and result['event']['budget_notice']
    asyncio.run(run())
