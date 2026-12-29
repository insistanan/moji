"""Python 3.10+。在受信任的宿主后端运行，替换示例资料并按登录身份绑定会话。"""

import json
import os
from contextlib import closing
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen


class Agent:
    def __init__(self, url, token):
        self.url = url.rstrip('/')
        self.token = token

    def open(self, path, body=None, *, headers=None, method=None):
        fields = dict(headers or {})
        if self.token:
            fields['Authorization'] = f'Bearer {self.token}'
        if body is not None:
            fields['Content-Type'] = 'application/json'
        data = json.dumps(body).encode() if body is not None else None
        request = Request(self.url + path, data=data, headers=fields, method=method)
        try:
            return urlopen(request, timeout=60)
        except HTTPError as error:
            with error:
                problem = json.load(error)
            raise RuntimeError(f"HTTP {error.code} {problem['code']}: {problem['error']}") from error

    def json(self, path, body=None, *, method=None):
        with self.open(path, body, method=method) as response:
            return json.load(response)

    def frames(self, path, after=None):
        headers = {'Accept': 'text/event-stream'}
        if after is not None:
            headers['Last-Event-ID'] = str(after)
        with self.open(path, headers=headers) as stream:
            name, data = '', []
            for raw in stream:
                line = raw.decode('utf-8').rstrip('\r\n')
                if not line:
                    if data:
                        yield name, json.loads('\n'.join(data))
                    name, data = '', []
                elif line.startswith('event:'):
                    name = line[6:].strip()
                elif line.startswith('data:'):
                    data.append(line[5:].lstrip())
            raise ConnectionError('SSE 连接已关闭，请从已处理游标重连')

    def events(self, session_id, after):
        """同一会话按持久游标续读。外部写入成功后由调用方保存游标，重连时原样传回。"""
        path = f'/api/sessions/{quote(session_id, safe="")}/events?view=state'
        with closing(self.frames(path, after)) as stream:
            for name, frame in stream:
                if name == 'connected' and frame['replayTruncated']:
                    # SSE 只补发前 1000 条。保持连接，从最后处理的位置分页追回缺口。
                    while True:
                        query = urlencode({'sessionId': session_id, 'after': after, 'limit': 200})
                        page = self.json('/api/events?' + query)
                        for event in page['events']:
                            yield event
                            after = event['cursor']
                        if not page['hasMore']:
                            break
                elif name == 'agent_event' and frame['cursor'] is not None and frame['cursor'] > after:
                    yield frame
                    after = frame['cursor']
                # session_snapshot 的 eventCursor 用于恢复界面，不能确认外部写入。


def wait_for_run(agent, session_id, run_id, after):
    with closing(agent.events(session_id, after)) as events:
        for event in events:
            if event.get('runId') == run_id and event['type'] == 'run_finished':
                if event['status'] != 'completed':
                    raise RuntimeError(f"运行 {run_id} 以 {event['status']} 结束")
                return event['cursor']
            if event['type'] in ('branch_switched', 'session_deleted'):
                raise RuntimeError('会话已删除或分支已切换，停止旧任务')
            if event['type'] == 'tool_approval_requested':
                print('请在宿主审批界面处理工具请求', event['toolCallId'])


def run_example(agent, model_key):
    session_id = agent.json('/api/sessions', {'title': '项目部署示例'})['session']['id']
    path = '/api/sessions/' + quote(session_id, safe='')
    print('会话', session_id)
    first = agent.json(path + '/runs', {
        'modelKey': model_key,
        'input': '项目使用什么数据库？',
        'references': [{'source': 'project', 'key': 'db:v1', 'text': '项目使用 PostgreSQL。'}],
    })
    cursor = wait_for_run(agent, session_id, first['runId'], 0)
    run = agent.json('/api/runs/' + quote(first['runId'], safe=''))
    # 模拟检索在首轮结束后返回。生产环境从可信的会话绑定和已提交输入取得锚点。
    late = {'source': 'project', 'key': 'deploy:v1', 'text': '服务部署在预发集群。'}
    receipt = agent.json(path + '/references', {
        'anchorMessageId': run['triggerMessageId'], 'runId': first['runId'], 'references': [late],
    })
    print('入箱回执', receipt)
    second = agent.json(path + '/runs', {'modelKey': model_key, 'input': '服务部署在哪里？'})
    # 第一次订阅已断开，使用首轮结束事件的游标恢复，包含断开期间已提交的资料。
    cursor = wait_for_run(agent, session_id, second['runId'], cursor)
    branch = agent.json(path + '/state')['activeBranch']
    if not any(m.get('runId') == second['runId'] and m.get('reference', {}).get('key') == late['key'] for m in branch):
        raise RuntimeError(f"未看到晚到资料，请检查 {path}/references")
    print('已提交部署资料，最后处理的游标', cursor)


if __name__ == '__main__':
    api = Agent(os.environ['AGENT_URL'], os.environ.get('AGENT_API_TOKEN'))
    run_example(api, os.environ['AGENT_MODEL_KEY'])
