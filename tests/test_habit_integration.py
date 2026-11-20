"""Built-in habit tools and coordinator using real rc.5 and synthetic services/data."""
import json
from datetime import datetime, timedelta, timezone
import pytest
from settings import read_config,write_config
from proactive import defaults,ProactiveStore
from support import call
from test_desktop import Desktop,DESKTOP
from test_package import ARCHIVE,run_async
from test_schedule import value
from test_schedule_upgrade import start_channel,send

pytestmark=pytest.mark.skipif(DESKTOP is None or not ARCHIVE.exists(),reason='Requires Desktop and archive')

@run_async
async def test_embedded_habit_followup_isolated_from_goals_and_survives_restart(tmp_path):
    h=Desktop(tmp_path)
    try:
        await start_channel(h)
        h.model.script=['绑定成功。'];await send(h,'bind','绑定隔离会话')
        root=h.home/'telos';session=h.get()['proactive']['sessions'][0]['session']
        directory=next((root/'users').iterdir());data=tmp_path/'habits';data.mkdir()
        (data/'config.json').write_text(json.dumps({'owner_key':'telos:'+directory.name,'native_context':{'session_ids':[session]}}))
        p=defaults();p.update(enabled=True,session=session);p['heartbeat']['enabled']=False;p['modules']['habit_coach']['enabled']=True
        # Goal strategy deliberately remains enabled; habit turns must not inherit its prerequisites.
        await h.action('apply',habit_coach={'enabled':True,'data_dir':str(data)},proactive=p)
        assert h.get()['proactive']['modules']['habit_coach']['phase']=='ready',h.get()
        observed={}
        def plan(req):
            result=value(req);assert result.get('ok'),result
            observed['habit']=result['habit']['habit_id']
            return call('plan',{'habit_id':observed['habit'],'plan':{'direction':'保持阅读','minimum_action':'读一页','completion_criteria':'读完一页','cue':'刷牙后','frequency':'daily'},'accepted':True},'habit_plan')
        def follow(req):
            result=value(req);assert result.get('ok'),result
            return call('follow',{'habit_id':observed['habit'],'due_at':(datetime.now(timezone.utc)+timedelta(seconds=12)).isoformat(),'reason':'问问阅读尝试是否容易'},'habit_followup')
        def scheduled(req):
            result=value(req);assert result.get('ok'),result
            observed['event']=result['host']['task_id'];return '已约定回访。'
        h.model.script=[call('setup',{'action':'create','name':'阅读'},'habit_setup'),plan,follow,scheduled]
        await send(h,'setup','我认可读一页的计划，稍后请回访我')
        store=ProactiveStore(root);event=store.event(observed['event'],session)
        assert event['feature_id']=='habit_coach'
        h.stop()
        # Preserve the authorized dataset and original event across a real host restart.
        h.model.script=[call('read',{'habit_id':observed['habit']},'habit_context'),
            call('notice',{'message':'阅读尝试有什么困难吗？'},'notify_user'),'不应重复发出的结尾']
        await h.start()
        await h.wait(lambda:'阅读尝试有什么困难吗？' in json.dumps(h.services.sent,ensure_ascii=False),timeout=35)
        sent=json.dumps(h.services.sent,ensure_ascii=False)
        assert '不应重复发出的结尾' not in sent
        assert store.event(observed['event'],session)['state']=='sent'
        request=h.model.requests[-1];text=json.dumps(request,ensure_ascii=False)
        assert '本轮只执行习惯回访' in text
        assert not h.services.apple.writes
        # Module off preserves its data and leaves ordinary chat available.
        await h.action('apply',habit_coach={'enabled':False,'data_dir':str(data)})
        assert (data/'habit-coach.sqlite').exists()
        h.model.script=['普通聊天仍正常。'];await send(h,'after-disable','你好')
        assert not any(t['name']=='habit_context' for t in h.model.requests[-1]['tools'])
    finally:await h.close()
