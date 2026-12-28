"""Read-only allocation proposal. Docker creation still rejects concurrent collisions."""
import ipaddress
import json
import random
import subprocess
ids = subprocess.check_output(['sudo','-n','docker','network','ls','-q'],text=True).split()
networks = json.loads(subprocess.check_output(['sudo','-n','docker','network','inspect',*ids],text=True))
routes = json.loads(subprocess.check_output(['/usr/sbin/ip','-j','-4','route','show','table','all'],text=True))
used = []
for network in networks:
    for config in network.get('IPAM',{}).get('Config',[]) or []:
        if config.get('Subnet'):
            subnet = ipaddress.ip_network(config['Subnet'])
            if subnet.version == 4: used.append(subnet)
for route in routes:
    dst = route.get('dst','default')
    if dst != 'default':
        subnet = ipaddress.ip_network(dst,strict=False)
        if subnet.prefixlen != 0: used.append(subnet)
candidates = list(ipaddress.ip_network('10.240.0.0/16').subnets(new_prefix=28))
random.SystemRandom().shuffle(candidates)
selected = []
for candidate in candidates:
    if not any(candidate.overlaps(old) for old in used):
        selected.append(str(candidate))
        used.append(candidate)
        if len(selected) == 3: break
assert len(selected) == 3, 'NO_NONOVERLAPPING_TEST_SUBNET'
print(json.dumps(dict(zip(['control','primary','peer'],selected))))
