"""Native rc.5 search through WeChat, with a local API and synthetic credentials."""
import asyncio
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import threading

import pytest

from settings import read_config, write_config
from support import call
from test_desktop import Desktop, DESKTOP
from test_history import results, tool_text
from test_package import ARCHIVE, run_async


@pytest.mark.skipif(DESKTOP is None or not ARCHIVE.exists(), reason='Requires Desktop and archive')
@run_async
async def test_desktop_native_search_results_and_provider_failure(tmp_path):
    d=Desktop(tmp_path)
    if d.env['DSH_CLIENT_VERSION']!='0.2.2-rc.5':
        pytest.skip('Checks the rc.5 Search API contract')
    seen=[]
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*args):pass
        def do_POST(self):
            data=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            seen.append((self.path,data))
            failed=data['query']=='synthetic failure'
            self.send_response(503 if failed else 200)
            self.send_header('Content-Type','application/json');self.end_headers()
            self.wfile.write(json.dumps({'error':'synthetic provider unavailable'} if failed else
                {'results':[{'url':'https://example.invalid/telos-search','title':'Synthetic search result',
                             'snippet':'SEARCH_FIXTURE_OK','date':None}]}).encode())
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    d.env['DSH_WEB_SEARCH_PROVIDER']='deepseek-search-api'
    patch=d.profile/'cordis.patch.yml';rows=json.loads(patch.read_text())
    rows.append({'id':'web-deepseek-api','config':{
        'searchBaseURL':f'http://127.0.0.1:{server.server_port}',
        'searchBilling':'api-key','searchApiKeyEnv':'DEEPSEEK_API_KEY'}})
    patch.write_text(json.dumps(rows))
    observed=[]
    def found(request):
        result=results(request)[-1]
        assert not result.get('is_error') and 'SEARCH_FIXTURE_OK' in tool_text(result),result
        observed.append('result')
        return call('search-failure',{'queries':['synthetic failure']},'web_search')
    def failed(request):
        result=results(request)[-1]
        assert result.get('is_error') and 'synthetic provider unavailable' in tool_text(result),result
        observed.append('failure')
        return '已查询到部分信息，后续搜索服务暂不可用。'
    d.model.script=[call('search',{'queries':['synthetic success']},'web_search'),found,failed]
    try:
        await d.start();await d.action('save',tools={'apple':False,'maps':False})
        config=read_config(d.home/'telos')
        config['wechat'].update(base_url=d.services.url,cdn_base_url=d.services.url)
        write_config(d.home/'telos',config)
        await d.action('login');await d.action('start')
        d.services.push('search-native','测试搜索结果和失败处理')
        await d.wait(lambda:len(d.services.sent)>0)
        assert observed==['result','failure']
        assert [path for path,_ in seen]==['/search','/search']
        assert not d.services.apple.writes
    finally:
        await d.close();await asyncio.to_thread(server.shutdown);server.server_close()
