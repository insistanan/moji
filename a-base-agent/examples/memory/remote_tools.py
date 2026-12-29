"""可选的远程工具宿主。与 http_sse.py 放在同一目录，从宿主进程导入。"""

import logging
from contextlib import closing
from urllib.parse import quote

from http_sse import Agent


def declaration(name, description, field, read_only):
    return {
        'name': name, 'description': description, 'readOnly': read_only,
        'requiresApproval': not read_only, 'allowSessionAutoApprove': False,
        'inputSchema': {
            'type': 'object', 'additionalProperties': False, 'required': [field],
            'properties': {field: {'type': 'string', 'minLength': 1}},
        },
    }


TOOLS = [
    declaration('memory_search', '查询当前用户已授权的资料', 'query', True),
    declaration('memory_write', '保存用户明确要求记住的内容', 'text', False),
]


def serve_tools(api, host_id, registration_key, authorize):
    """authorize(session_id, tool_name) 按宿主的可信绑定校验权限，返回限于该用户的外部服务。"""
    registration = api.json('/api/tool-hosts', {
        'hostId': host_id, 'registrationKey': registration_key, 'tools': TOOLS,
    })
    channel = Agent(api.url, registration['token'])
    path = '/api/tool-hosts/' + quote(host_id, safe='')
    with closing(channel.frames(path + '/events')) as stream:
        for name, frame in stream:
            if name == 'tool_cancelled':
                logging.info('底座已取消调用 %s', frame['call']['callId'])
                continue
            calls = frame['calls'] if name == 'host_snapshot' else [frame['call']]
            for call in calls:
                if call['status'] == 'claimed':
                    # 执行结果未知，交给宿主核账，绝不在重连时重复写入。
                    logging.warning('请核对已领取的调用 %s', call['callId'])
                    continue
                identity = {'runId': call['runId'], 'toolCallId': call['toolCallId']}
                endpoint = path + '/calls/' + quote(call['callId'], safe='')
                claimed = channel.json(endpoint + '/claim', identity)
                fields = ('callId', 'sessionId', 'runId', 'toolCallId', 'toolName', 'input')
                if (claimed['status'] != 'claimed' or claimed['hostId'] != host_id
                        or any(claimed[field] != call[field] for field in fields)):
                    raise RuntimeError('领取的工具调用与请求不一致，已停止执行')
                output = execute(claimed, authorize)
                receipt = channel.json(endpoint + '/result', {**identity, 'output': output})
                if receipt.get('ok') is not True:
                    raise RuntimeError('工具结果未确认，请核对调用记录')


def execute(call, authorize):
    try:
        name = call['toolName']
        memory = authorize(call['sessionId'], name)
        if name == 'memory_search':
            result = memory.search(call['input']['query'])
        elif name == 'memory_write':
            result = memory.write(call['input']['text'], idempotency_key=call['callId'])
        else:
            raise ValueError('不支持的工具')
        # 外部 SDK 只在操作确认成功后返回允许模型读取的文本。失败必须抛错。
        if not isinstance(result, str):
            raise TypeError('外部服务应返回文本结果')
        return {'content': [{'type': 'text', 'text': result}]}
    except Exception as error:
        logging.error('工具调用 %s 失败，错误类型 %s', call['callId'], type(error).__name__)
        return {'isError': True, 'content': [{'type': 'text', 'text': '资料操作未能确认成功，请核对权限与操作结果。'}]}
