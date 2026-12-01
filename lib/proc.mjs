import fs from 'node:fs';
import { t } from './i18n.mjs';

// Where /proc is read. Tests point it at a fake tree.
let procRoot = '/proc';

export function setProcRoot(root) {
  procRoot = root || '/proc';
}

// zombie: /proc says the PID has exited and waits only to be reaped (Z), or is
// being torn down (X). A process whose parent ended is adopted by PID 1, and in
// a container without an init (magpie itself as PID 1) nothing may ever reap
// it, while kill(pid, 0) still succeeds on it. Off Linux there is no /proc and
// an unreadable entry is not evidence of exit: both answer false.
export function zombie(pid) {
  let stat;
  try { stat = fs.readFileSync(`${procRoot}/${pid}/stat`, 'utf8'); } catch { return false; }
  // The command name, in parentheses, can hold spaces and ')'; the state follows the last ')'.
  const state = stat.slice(stat.lastIndexOf(')') + 1).trim()[0];
  return state === 'Z' || state === 'X';
}

// processAlive: a PID that can still run. EPERM means it exists under another
// user; a zombie has exited.
export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (err) { if (err.code !== 'EPERM') return false; }
  return !zombie(pid);
}

// processExists: as processAlive, but a failed probe other than ESRCH counts as
// alive, for callers that must not reclaim what they cannot inspect.
export function processExists(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (err) { if (err.code === 'ESRCH') return false; }
  return !zombie(pid);
}

/**
 * Returns whether the current process appears to be running inside a container.
 */
export function isContainerEnv({
  env = process.env,
  platform = process.platform,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
} = {}) {
  const override = String(env?.DOCKER_CONTAINER || '').trim().toLowerCase();
  if (override === '1' || override === 'true') return true;
  if (override === '0' || override === 'false') return false;
  if (String(env?.container || '').trim()) return true;
  if (String(env?.KUBERNETES_SERVICE_HOST || '').trim()) return true;
  if (platform !== 'linux') return false;
  try {
    if (existsSync('/.dockerenv') || existsSync('/run/.containerenv')) return true;
  } catch {}
  try {
    const cgroup = readFileSync('/proc/1/cgroup', 'utf8');
    if (/(?:docker|containerd|kubepods|podman|lxc)/i.test(cgroup)) return true;
  } catch {}
  return false;
}

// Container runtimes publish the host under these names. Exact aliases are those that do not
// share a namespace; the namespaces below cover host.docker.internal, gateway.docker.internal,
// kubernetes.docker.internal and host.containers.internal (Podman), including past and future
// members without another allowlist edit.
const CONTAINER_HOST_NAMES = new Set([
  'docker.for.mac.host.internal',
  'host.k3d.internal',
  'host.lima.internal',
  'host.minikube.internal',
  'host.orb.internal'
]);
const CONTAINER_HOST_SUFFIXES = ['.docker.internal', '.containers.internal'];

// Kept next to the rules above so the UI error message cannot drift from what is accepted.
export const LOCAL_HTTP_HOST_HINT = 'localhost, *.localhost, 127.0.0.0/8, [::1], or a container host alias such as host.docker.internal';

function bareHostname(value) {
  return String(value || '').trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
}

function ipv4Loopback(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const octets = match.slice(1).map(Number);
  return octets[0] === 127 && octets.every(octet => octet <= 255);
}

// WHATWG URL canonicalizes ::ffff:127.0.0.1 to ::ffff:7f00:1.
function ipv4MappedLoopback(host) {
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mapped) return parseInt(mapped[1], 16) >> 8 === 0x7f;
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(host);
  return Boolean(dotted && ipv4Loopback(dotted[1]));
}

/**
 * Returns whether a hostname is a loopback address: localhost, *.localhost (RFC 6761), all of
 * 127.0.0.0/8, ::1, or IPv4-mapped IPv6 loopback.
 */
export function isLoopbackHost(hostname) {
  const host = bareHostname(hostname);
  if (!host) return false;
  return host === 'localhost'
    || host.endsWith('.localhost')
    || host === '::1'
    || ipv4Loopback(host)
    || ipv4MappedLoopback(host);
}

/**
 * Returns whether a hostname is a container runtime's alias for the host machine
 * (host.docker.internal, host.containers.internal, host.lima.internal, ...).
 */
export function isContainerHost(hostname) {
  const host = bareHostname(hostname);
  if (!host) return false;
  return CONTAINER_HOST_NAMES.has(host) || CONTAINER_HOST_SUFFIXES.some(suffix => host.endsWith(suffix));
}

/**
 * Returns whether plain HTTP to this hostname is safe by default: loopback or a container
 * runtime's host alias. DNS can still point these names elsewhere, so this is a guard against
 * accidental plaintext, not a security boundary.
 */
export function isLocalHTTPHost(hostname) {
  return isLoopbackHost(hostname) || isContainerHost(hostname);
}

/**
 * Returns whether a proxy URL points to loopback (127.0.0.0/8, localhost, *.localhost, or ::1).
 */
export function isLoopbackProxy(proxy) {
  const raw = String(proxy || '').trim();
  if (!raw) return false;
  try {
    return isLoopbackHost(new URL(raw).hostname);
  } catch {
    return false;
  }
}

/**
 * Returns a Docker-specific hint when a loopback proxy URL is used inside a container.
 */
export function dockerProxyHint(proxy, opts = {}) {
  const inContainer = opts.container ?? isContainerEnv(opts);
  if (!inContainer || !isLoopbackProxy(proxy)) return '';
  return t(
    'This is running in a container. 127.0.0.1/localhost inside the container is the container itself, not a proxy on the host. If the proxy is on the host, use http://host.docker.internal:<port> (Linux Docker needs --add-host=host.docker.internal:host-gateway), the host\'s LAN IP, or --network host.',
    '检测到当前运行在容器环境中，容器内的 127.0.0.1/localhost 指向容器自身而非宿主机代理；若代理在宿主机上，请改用 http://host.docker.internal:<端口>（Linux Docker 需添加 --add-host=host.docker.internal:host-gateway）、宿主机局域网 IP，或使用 --network host。'
  );
}
