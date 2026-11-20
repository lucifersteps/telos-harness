"""插件自己的非敏感配置；凭据由 Harness credentials 服务保存。"""
import json
import os
from pathlib import Path

def health_receiver_options(config):
    value=config.get('health_receiver',{})
    if not isinstance(value,dict) or set(value)-{'enabled','root'} or type(value.get('enabled',False)) is not bool:
        raise ValueError('健康数据接入配置无效。')
    root=value.get('root')
    if root is not None and (not isinstance(root,str) or not root or not Path(root).is_absolute()):
        raise ValueError('健康接收端目录必须是绝对路径。')
    if value.get('enabled') and not root:
        raise ValueError('开启健康数据接入前需要配置接收端目录。')
    return {'enabled':False,**value}

DEFAULTS={'version':1,'max_steps':24,'persona':'default','direct_write':True,'wechat':{'enabled':False}}

def runtime_options(config):
    direct=config.get('direct_write',True)
    if type(direct) is not bool:raise ValueError('直接写入开关必须为布尔值。')
    tools=config.get('tools',{})
    if not isinstance(tools,dict) or set(tools)-{'apple','maps'} or any(type(v) is not bool for v in tools.values()):
        raise ValueError('工具开关必须为 apple/maps 布尔值。')
    model=config.get('model_selection')
    if model is not None:
        if (not isinstance(model,dict) or set(model)-{'provider','model','reasoningEffort'}
            or not all(isinstance(model.get(k),str) and model[k].strip() for k in ('provider','model'))
            or any(not isinstance(v,str) or not v.strip() or len(v)>256 for v in model.values())):
            raise ValueError('请选择有效的 DSH 模型。')
    habits=config.get('habit_coach',{'enabled':False})
    if not isinstance(habits,dict) or set(habits)-{'enabled','data_dir'} or type(habits.get('enabled',False)) is not bool or ('data_dir' in habits and (not isinstance(habits['data_dir'],str) or not Path(habits['data_dir']).is_absolute())):
        raise ValueError('习惯模块配置无效。')
    from proactive import validate
    proactive=validate(config.get('proactive'))
    if 'habit_coach' in config and not habits.get('enabled',False):
        proactive['modules']['habit_coach']['enabled']=False
    return {'habit_coach':{'enabled':False,**habits},'health_receiver':health_receiver_options(config),'proactive':proactive,'direct_write':direct,'tools':{'apple':True,'maps':True,**tools},'model_selection':model}

def read_config(root):
    path=Path(root)/'config.json'
    if not path.exists():return json.loads(json.dumps(DEFAULTS))
    value=json.loads(path.read_text())
    if value.get('version')!=1:raise ValueError('不支持此配置版本；请使用对应版本插件，原文件未修改。')
    return value

def write_config(root,value):
    root=Path(root);root.mkdir(parents=True,exist_ok=True,mode=0o700)
    path=root/'config.json';temp=path.with_suffix('.tmp')
    fd=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
    with os.fdopen(fd,'w') as f:
        json.dump(value,f,ensure_ascii=False,indent=2);f.flush();os.fsync(f.fileno())
    os.replace(temp,path)
