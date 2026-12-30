#!/usr/bin/env python3
"""Dedicated VM only. Own run resources; never prune/remove volumes or read App secrets."""
import datetime, hashlib, json, os, pathlib, secrets, socket, subprocess, sys, time
assert socket.gethostname() == 'deploydock-test' and os.getuid() == 1000
source = pathlib.Path(__file__).resolve().parents[2]
review = len(sys.argv)>1 and sys.argv[1]=='reload-review'
assert len(sys.argv)==1 or (len(sys.argv)==2 and review)
run = secrets.token_hex(8)
root = pathlib.Path('/home/ubuntu/deploydock-m0-06') / run
root.mkdir(parents=True, mode=0o700)
evidence = root / 'evidence'; evidence.mkdir(mode=0o700)
prefix = 'dd06-' + run

def call(args, **kwargs):
    return subprocess.check_output(args, text=True, stderr=subprocess.PIPE, timeout=kwargs.pop('timeout', 120), **kwargs).strip()
def docker(*args, **kwargs): return call(['sudo', '-n', 'docker', *args], **kwargs)
def inventory():
    ids = docker('ps', '-aq', '--no-trunc').split()
    items = json.loads(docker('inspect', *ids)) if ids else []
    return {x['Id']: {'status': x['State']['Status'], 'started': x['State']['StartedAt'], 'finished': x['State']['FinishedAt']} for x in items}
def free():
    st = os.statvfs(root); return st.f_bavail * st.f_frsize
def save(name, data):
    p=evidence/name; p.write_text(json.dumps(data, indent=2)+'\n'); p.chmod(0o600)
assert free() > 8 * 1024**3
before = inventory(); disk_before=free()
save('before.json', {'at': datetime.datetime.now(datetime.timezone.utc).isoformat(), 'containers': before, 'diskFreeBytes': disk_before})
print(json.dumps({'run':run,'root':str(root),'diskBefore':disk_before}),flush=True)
node='node:22.19.0-bookworm-slim'; pg='postgres:17.12-bookworm'; caddy='caddy:2.11.9-alpine'
# Only the missing pinned Caddy image is pulled. Cached Node/PG are reused.
try: docker('image','inspect',caddy)
except subprocess.CalledProcessError: docker('pull',caddy,timeout=240)
images={name:json.loads(docker('image','inspect',name))[0] for name in [node,pg,caddy]}
assert all(x['Architecture']=='arm64' for x in images.values())
save('images.json',{k:{'id':v['Id'],'digests':v['RepoDigests'],'architecture':v['Architecture'],'size':v['Size']} for k,v in images.items()})
nodebin='/home/ubuntu/deploydock-m0-02/tools/bin/node'
initial=call([nodebin,'--input-type=module','-e',f"import {{config}} from '{source}/packages/proxy-poc/dist/model.js'; console.log(JSON.stringify(config(0)));"],cwd=source)
(root/'bootstrap.json').write_text(initial); (root/'bootstrap.json').chmod(0o644)
(root/'app.cjs').write_text("const http=require('node:http'),fs=require('node:fs');http.createServer((q,s)=>s.end(process.env.APP==='A'?'A:'+q.url.slice(1):'B')).listen(8080,'0.0.0.0');process.on('SIGTERM',()=>process.exit(0));")
(root/'.env').write_text('PGPASSWORD='+secrets.token_hex(24)+'\n'); (root/'.env').chmod(0o600)
labels={'deploydock.poc':'m0-06','deploydock.run':run}
def service(image, memory, cpus, networks):
    return {'image':image,'labels':labels,'mem_limit':memory,'cpus':cpus,'pids_limit':64,'networks':networks,'security_opt':['no-new-privileges:true'],'logging':{'driver':'json-file','options':{'max-size':'1m','max-file':'1'}}}
services={}
s=service(node,'64m',.25,[]);s.update({'user':'0:0','volumes':['admin:/admin','state:/config'],'command':['node','-e',"const f=require('fs');for(const p of ['/admin','/config']){f.chownSync(p,1000,1000);f.chmodSync(p,0o770)}"],'network_mode':'none'});del s['networks'];services['init']=s
s=service(pg,'384m',1,['control']);s.update({'environment':{'POSTGRES_USER':'poc','POSTGRES_DB':'poc','POSTGRES_PASSWORD':'${PGPASSWORD}'},'volumes':['pg:/var/lib/postgresql/data'],'healthcheck':{'test':['CMD-SHELL','pg_isready -U poc -d poc'],'interval':'1s','timeout':'2s','retries':40}});services['postgres']=s
for app in ['a','b']:
    s=service(node,'32m',.25,[app]);s.update({'user':'1000:1000','read_only':True,'cap_drop':['ALL'],'environment':{'APP':app.upper()},'volumes':[str(root/'app.cjs')+':/app.cjs:ro'],'command':['node','/app.cjs']});services['app-'+app]=s
s=service(caddy,'128m',.5,['a','b','control']);s.update({'user':'1000:1000','read_only':True,'cap_drop':['ALL'],'tmpfs':['/data:uid=1000,gid=1000'],'volumes':['admin:/admin','state:/config',str(root/'bootstrap.json')+':/bootstrap.json:ro'],'ports':['127.0.0.1::8080'],'command':['caddy','run','--resume','--config','/bootstrap.json'],'depends_on':{'init':{'condition':'service_completed_successfully'}}});services['caddy']=s
s=service(node,'256m',1,['control']);s.update({'user':'1000:1000','read_only':True,'cap_drop':['ALL'],'environment':{'PGPASSWORD':'${PGPASSWORD}'},'volumes':[str(source)+':/work:ro'],'working_dir':'/work','command':['node','packages/proxy-poc/dist/server.js'],'depends_on':{'postgres':{'condition':'service_healthy'}}});services['stream']=s
s=service(node,'512m',1,['control']);s.update({'user':'1000:1000','read_only':True,'cap_drop':['ALL'],'tmpfs':['/tmp:uid=1000,gid=1000,size=16m'],'environment':{'PGPASSWORD':'${PGPASSWORD}'},'volumes':[str(source)+':/work:ro',str(evidence)+':/evidence','admin:/admin',str(root/'caddy-bin')+':/usr/local/bin/caddy:ro'],'working_dir':'/work','entrypoint':['node','packages/proxy-poc/dist/experiment.js'],'profiles':['experiment']});services['controller']=s
subnets=json.loads(call(['python3',str(source/'tests/fixtures/m0-04/select-subnets.py')]))
allocation=dict(zip(['control','a','b'],[subnets['control'],subnets['primary'],subnets['peer']]))
save('subnets.json',allocation)
compose={'name':prefix,'services':services,'networks':{k:{'internal':True,'labels':labels,'ipam':{'config':[{'subnet':allocation[k]}]}} for k in ['a','b','control']},'volumes':{k:{'labels':labels} for k in ['admin','state','pg']}}
(root/'compose.json').write_text(json.dumps(compose));(root/'compose.json').chmod(0o600)
base=['compose','--env-file',str(root/'.env'),'-f',str(root/'compose.json')]
owned=[]; outcome='FAIL'; failure=None
try:
    docker(*base,'up','-d',timeout=120)
    cid=docker(*base,'ps','-q','caddy')
    docker('cp',cid+':/usr/bin/caddy',str(root/'caddy-bin'));call(['sudo','-n','chown','1000:1000',str(root/'caddy-bin')]);os.chmod(root/'caddy-bin',0o755)
    for _ in range(40):
        try: docker('exec',cid,'caddy','version'); break
        except subprocess.CalledProcessError: time.sleep(.25)
    save('version.json',{'caddy':docker('exec',cid,'caddy','version'),'docker':docker('version','--format','{{.Server.Version}}'),'compose':docker('compose','version','--short')})
    # Positive admin calls are in controller; A/B test socket absence and TCP refusal themselves.
    boundaries=[]
    for app in ['app-a','app-b']:
        aid=docker(*base,'ps','-q',app)
        data=json.loads(docker('inspect',aid))[0]
        assert not any(x['Destination']=='/admin' for x in data['Mounts'])
        probe="const fs=require('fs'),net=require('net');if(fs.existsSync('/admin/caddy.sock'))process.exit(2);const s=net.connect({host:'caddy',port:2019});s.setTimeout(1000);s.on('connect',()=>process.exit(3));s.on('timeout',()=>{s.destroy();console.log('TCP_DENIED')});s.on('error',()=>console.log('TCP_DENIED'));"
        assert docker('exec',aid,'node','-e',probe)=='TCP_DENIED'
        boundaries.append({'app':app,'adminMount':False,'tcpAdmin':'DENIED'})
    data=json.loads(docker('inspect',cid))[0]
    assert set(data['HostConfig']['PortBindings'])=={'8080/tcp'}
    save('boundaries.json',{'apps':boundaries,'published':data['HostConfig']['PortBindings'],'adminPublished':False})
    for phase in (['reload'] if review else ['routing','streaming']):
        if phase=='streaming':
            old=json.loads(docker('inspect',cid))[0]['State']['StartedAt'];docker('restart',cid);time.sleep(1)
            new=json.loads(docker('inspect',cid))[0]['State']['StartedAt'];assert old!=new
            save('restart.json',{'containerId':cid,'beforeStartedAt':old,'afterStartedAt':new})
        name=prefix+'-'+phase
        owned.append(name)
        try:
            args=['--entrypoint','node'] if review else []
            command=['packages/proxy-poc/dist/reload-experiment.js'] if review else [phase]
            output=docker(*base,'run','--name',name,'--no-deps',*args,'controller',*command,timeout=180); print(output,flush=True)
        except subprocess.CalledProcessError:
            p=evidence/(phase+'.json')
            if p.exists(): print(p.read_text(),flush=True)
            raise
    live_ids=docker('ps','-q','--filter','label=deploydock.run='+run).split()
    save('container-stats.json',[json.loads(line) for line in docker('stats','--no-stream','--format','{{json .}}',*live_ids).splitlines()])
    assert free() > 8 * 1024**3
    outcome='PASS'
except Exception as e:
    failure=type(e).__name__ # No command/env/raw container log disclosure.
finally:
    if review and 'cid' in locals():
        try:
            # Runtime logs only: allowlisted fields, never request headers/config/env.
            raw=subprocess.run(['sudo','-n','docker','logs',cid],capture_output=True,text=True,timeout=10)
            import re
            logs=[]
            for line in (raw.stdout+'\n'+raw.stderr).splitlines():
                try: item=json.loads(line)
                except ValueError: continue
                item={k:v for k,v in item.items() if k in ['ts','level','logger','msg','error','duration']}
                clean=re.sub(r'(?i)(bearer\s+|dd_session=|token=|password=|secret=)[^\s;"\\]+','[REDACTED]',json.dumps(item))
                logs.append(json.loads(clean))
            save('caddy-runtime.json',logs)
        except Exception as error:
            outcome='FAIL';failure='LOG_EVIDENCE_'+type(error).__name__
            # Evidence failure must not skip stopping this run's containers.
    docker(*base,'stop',timeout=60)
    for name in owned:
        try:
            state=json.loads(docker('inspect',name))[0]
            assert state['Config']['Labels']['deploydock.run']==run
            if state['State']['Running']: docker('stop',name)
        except subprocess.CalledProcessError: pass
    now=inventory();assert all(now.get(k)==v for k,v in before.items())
    ids=docker('ps','-aq','--filter','label=deploydock.run='+run).split()
    resources=json.loads(docker('inspect',*ids)) if ids else []
    assert all(not x['State']['Running'] for x in resources)
    final={'status':outcome,'failure':failure,'run':run,'historicalContainers':len(before),'historicalUnchanged':True,'diskBeforeBytes':disk_before,'diskAfterBytes':free(),'containers':[{'id':x['Id'],'name':x['Name'],'status':x['State']['Status'],'exitCode':x['State']['ExitCode'],'oomKilled':x['State']['OOMKilled']} for x in resources],'volumes':docker('volume','ls','-q','--filter','label=deploydock.run='+run).split(),'networks':docker('network','ls','-q','--filter','label=deploydock.run='+run).split(),'volumesPreserved':True}
    save('final.json',final);print(json.dumps(final),flush=True)
if outcome!='PASS':sys.exit(1)
