import net from 'node:net';
import { existsSync } from 'node:fs';
const [action, value] = process.argv.slice(2);
if (action === 'isolation') {
  if (!net.isIPv4(value ?? '')) throw new Error('Invalid probe target');
  const reachable = await new Promise((resolve) => {
    const socket = net.connect({ host: value, port: 8080 });
    const finish = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(1500, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
  console.log(
    JSON.stringify({
      reachable,
      socketPresent: existsSync('/var/run/docker.sock'),
    }),
  );
  process.exitCode = reachable ? 1 : 0;
} else {
  if (
    !['health', 'read', 'write'].includes(action) ||
    (action === 'write' && !['a', 'b'].includes(value))
  )
    throw new Error('Invalid probe');
  const path =
    action === 'health'
      ? '/health'
      : action === 'read'
        ? '/marker'
        : `/marker/${value}`;
  const response = await fetch(`http://127.0.0.1:8080${path}`, {
    method: action === 'write' ? 'PUT' : 'GET',
    signal: AbortSignal.timeout(2500),
  });
  if (!response.ok) throw new Error('Fixture unavailable');
  console.log(await response.text());
}
