import { BlockList, isIP } from 'node:net';
import { ValidationError } from './identity.js';

const SETTING_NAME = 'network_access';
const CACHE_MS = 10000;
const MAX_RANGES = 50;

export const DEFAULT_POLICY = Object.freeze({ restrictToAllowedNetworks: false, allowedRanges: [] });

// Accepts "203.0.113.7", "203.0.113.0/24", "2001:db8::/48". Returns the
// canonical "address/prefix" form or throws a ValidationError.
export function parseRange(text) {
  if (typeof text !== 'string') throw new ValidationError('Network range must be text');
  const trimmed = text.trim();
  const [address, prefixText, extra] = trimmed.split('/');
  if (extra !== undefined) throw new ValidationError(`"${trimmed}" is not a valid IP address or range`);
  const version = isIP(address);
  if (version === 0) throw new ValidationError(`"${trimmed}" is not a valid IP address or range`);
  const maxPrefix = version === 4 ? 32 : 128;
  let prefix = maxPrefix;
  if (prefixText !== undefined) {
    if (!/^\d{1,3}$/.test(prefixText) || Number(prefixText) > maxPrefix) {
      throw new ValidationError(`"${trimmed}" has an invalid prefix length (0 to ${maxPrefix})`);
    }
    prefix = Number(prefixText);
  }
  return `${address.toLowerCase()}/${prefix}`;
}

export function validatePolicy(input) {
  if (typeof input !== 'object' || input === null) throw new ValidationError('Settings must be an object');
  const { restrictToAllowedNetworks, allowedRanges } = input;
  if (typeof restrictToAllowedNetworks !== 'boolean') {
    throw new ValidationError('restrictToAllowedNetworks must be true or false');
  }
  if (!Array.isArray(allowedRanges)) throw new ValidationError('allowedRanges must be a list');
  if (allowedRanges.length > MAX_RANGES) throw new ValidationError(`At most ${MAX_RANGES} ranges are allowed`);
  const ranges = [...new Set(allowedRanges.filter((r) => typeof r !== 'string' || r.trim() !== '').map(parseRange))];
  if (restrictToAllowedNetworks && ranges.length === 0) {
    throw new ValidationError('Add at least one IP address or range before turning on the restriction');
  }
  return { restrictToAllowedNetworks, allowedRanges: ranges };
}

function buildBlockList(ranges) {
  const list = new BlockList();
  for (const range of ranges) {
    const [address, prefix] = range.split('/');
    list.addSubnet(address, Number(prefix), isIP(address) === 4 ? 'ipv4' : 'ipv6');
  }
  return list;
}

// Decides whether a student's request may proceed based on the client IP that
// Cloudflare saw. The teacher turns the restriction on for lab sessions and
// off for practice from home; the setting lives in the admin database so it
// takes effect without redeploying anything.
export class AccessPolicy {
  constructor(store) {
    this.store = store;
    this.cached = null;
    this.cachedAt = 0;
  }

  async current() {
    if (this.cached && Date.now() - this.cachedAt < CACHE_MS) return this.cached;
    const stored = await this.store.getSetting(SETTING_NAME, DEFAULT_POLICY);
    const policy = { ...DEFAULT_POLICY, ...stored };
    this.cached = { policy, blockList: buildBlockList(policy.allowedRanges) };
    this.cachedAt = Date.now();
    return this.cached;
  }

  async get() {
    return (await this.current()).policy;
  }

  async set(input) {
    const policy = validatePolicy(input);
    await this.store.setSetting(SETTING_NAME, policy);
    this.cached = null;
    return policy;
  }

  async allows(ip) {
    const { policy, blockList } = await this.current();
    if (!policy.restrictToAllowedNetworks) return true;
    const version = isIP(ip ?? '');
    if (version === 0) return false;
    return blockList.check(ip, version === 4 ? 'ipv4' : 'ipv6');
  }
}
