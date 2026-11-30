"""Real host loop with isolated model, WeChat and Apple fixtures."""
import asyncio
import json

from support import Harness, call, draft


def reviews(h):
    return [e for e in h.events if e['type']=='user/message'
            and e['data'].get('source',{}).get('kind')=='telos-stop-review']


def test_missing_write_is_repaired_in_same_turn_without_second_confirmation(tmp_path):
    async def run():
        fake='**创建 Apple 提醒事项**\n```text\n标题：测试提醒\n```\n回复【1】确认，回复【2】取消'
        h=Harness(tmp_path,[fake,'已完成。'])
        h.runtime.business.direct_write=True
        h.model.review_script=[call('repair',draft())]
        try:
            await h.submit('创建这项安排',key='human')
            assert len(h.native.writes)==1
            assert len(reviews(h))==1
            assert len([e for e in h.events if e['type']=='turn/start'])==1
            assert len([e for e in h.events if e['type']=='assistant/message'])==3
            assert len(h.model.all_requests)==3 and len(h.model.review_requests)==1
            assert h.runtime.business.active[h.session]['key']=='human'
            assert h.runtime.business.pending(h.session) is None
            assert all('回复【1】确认' not in text and '[TELOS STOP REVIEW]' not in text for text in h.sent)
            assert any('已保存' in text for text in h.sent)
            with h.runtime.business.db() as db:
                assert db.execute('SELECT count(*) FROM messages').fetchone()[0]==1
                assert db.execute('SELECT origin FROM drafts').fetchone()[0]=='human'
        finally:await h.close()
    asyncio.run(run())


def test_review_after_multiple_steps_keeps_real_batch_preview_and_confirmation(tmp_path):
    async def run():
        h=Harness(tmp_path,[call('query',{'action':'query','kind':'event'}),
            call('batch',{'action':'batch','operations':[draft('A'),draft('B')]}),
            '请确认预览。','完成。'])
        try:
            await h.submit('先预览两项安排',key='preview')
            assert len(reviews(h))==1
            pending=h.runtime.business.pending(h.session)
            assert pending['delivered'] and not h.native.writes
            evidence=json.loads(reviews(h)[0]['data']['content'][0]['text'].splitlines()[-1])
            assert [c['id'] for c in evidence['tool_calls']]==['query','batch']
            assert all(c['result_received'] for c in evidence['tool_calls'])
            assert evidence['business_state']['pending']['id']=='batch'
            await h.submit('1',key='confirm')
            assert len(reviews(h))==2
            assert len(h.native.writes)==2
            assert h.runtime.business.active[h.session]['key']=='confirm'
            assert h.runtime.business.pending(h.session) is None
        finally:await h.close()
    asyncio.run(run())


def test_successful_write_is_not_repeated_during_review(tmp_path):
    async def run():
        h=Harness(tmp_path,[call('create',draft()),'完成。','你好。'])
        h.runtime.business.direct_write=True
        try:
            await h.submit('创建安排')
            assert len(h.native.writes)==1 and len(reviews(h))==1
            assert len(h.model.all_requests)==3 and len(h.model.review_requests)==1
            await h.submit('你好')
            assert len(h.native.writes)==1 and len(reviews(h))==2
            assert h.sent[-1]=='你好。'
        finally:await h.close()
    asyncio.run(run())


def test_review_failure_withholds_unverified_card(tmp_path):
    async def run():
        h=Harness(tmp_path,['假卡片：回复【1】确认'])
        h.model.review_script=[{'_http_status':400}]*4
        try:
            await h.submit('创建安排')
            assert len(reviews(h))==1
            assert not h.native.writes
            assert not h.sent
            assert any(e['type']=='turn/end' and e['data']['reason']['kind']=='error' for e in h.events)
        finally:await h.close()
    asyncio.run(run())


def test_review_step_limit_withholds_candidate_without_extra_model_call(tmp_path):
    async def run():
        h=Harness(tmp_path,['尚未核验的回复。'])
        h.runtime.env['TELOS_MAX_STEPS']='1'
        try:
            await h.submit('创建安排')
            assert len(h.model.all_requests)==1
            assert not h.sent and not h.native.writes
            assert any(e['type']=='turn/end' and e['data']['reason']['kind']=='error' for e in h.events)
        finally:await h.close()
    asyncio.run(run())


def test_review_failure_preserves_real_save_receipt(tmp_path):
    async def run():
        h=Harness(tmp_path,[call('saved',draft()),'多余的未核验承诺。'])
        h.runtime.business.direct_write=True
        h.model.review_script=[{'_http_status':400}]*4
        try:
            await h.submit('创建安排')
            assert len(h.native.writes)==1 and len(reviews(h))==1
            assert any('已保存' in text for text in h.sent)
            assert all('未核验承诺' not in text for text in h.sent)
        finally:await h.close()
    asyncio.run(run())
