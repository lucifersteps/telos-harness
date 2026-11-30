"""Installed candidate on the actual Desktop Host, with isolated external services."""
import sys
import pytest
from settings import read_config,write_config
from support import call,draft
from test_package import ARCHIVE,run_async
from test_desktop import Desktop,DESKTOP


@pytest.mark.skipif(DESKTOP is None or not ARCHIVE.exists(),reason='Requires candidate archive and official Desktop')
@run_async
async def test_installed_desktop_repairs_false_confirmation(tmp_path):
    h=Desktop(tmp_path)
    try:
        await h.start()
        helper=tmp_path/'fake-apple'
        helper.write_text(f'#!{sys.executable}\nimport sys,json,urllib.request\nr=urllib.request.urlopen(urllib.request.Request({h.services.url+"/apple"!r},data=json.dumps({{"action":sys.argv[1],"args":json.load(sys.stdin)}}).encode(),headers={{"Content-Type":"application/json"}}))\nprint(r.read().decode())\n')
        helper.chmod(0o700)
        config=read_config(h.home/'telos')
        config.update(apple_helper=str(helper),direct_write=True)
        config['wechat'].update(base_url=h.services.url,cdn_base_url=h.services.url)
        write_config(h.home/'telos',config)
        await h.action('login');await h.action('start')
        h.model.script=['假确认卡片：回复【1】确认','已完成。']
        h.model.review_script=[call('repair',draft())]
        h.services.push('request','创建测试会议')
        await h.wait(lambda:bool(h.services.sent))
        texts=[s['msg']['item_list'][0]['text_item']['text'] for s in h.services.sent]
        assert len(h.services.apple.writes)==1
        assert any('已保存' in text for text in texts)
        assert not any('假确认卡片' in text or '回复【1】确认' in text for text in texts)
        assert len(h.model.all_requests)==3 and len(h.model.review_requests)==1
    finally:await h.close()
