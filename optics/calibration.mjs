export const MAX_CALIBRATION_BYTES = 256 * 1024;
const MAX_REVISIONS = 128;

function object(value, where, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(where + ' must be an object');
  }
  if (Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error(where + ' contains an unknown field');
  }
}

function integer(value, min, max, where) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(where + ' is out of range');
  }
  return value;
}

function number(value, min, max, where) {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(where + ' is out of range');
  }
  return value;
}

function readChannel(value, index, location) {
  const where = location + '.channels[' + index + ']';
  object(value, where, ['nm', 'response', 'weight', 'saturation']);
  if (!Array.isArray(value.response) || value.response.length !== 2) {
    throw new Error(where + ' requires a two-component response');
  }
  return {
    nm: integer(value.nm, 200, 1100, where + '.nm'),
    response: value.response.map((x, i) => number(x, 0, 100, where + '.response[' + i + ']')),
    weight: number(value.weight, 1e-4, 100, where + '.weight'),
    saturation: integer(value.saturation, 512, 4095, where + '.saturation')
  };
}

function grams(channels) {
  const normal = { xx: 0, xy: 0, yy: 0 };
  for (const channel of channels) {
    const [x, y] = channel.response;
    normal.xx += channel.weight * x * x;
    normal.xy += channel.weight * x * y;
    normal.yy += channel.weight * y * y;
  }
  normal.det = normal.xx * normal.yy - normal.xy * normal.xy;
  if (normal.det <= normal.xx * normal.yy * 1e-8 || normal.det <= 1e-10) {
    throw new Error('calibration response cannot separate the two components');
  }
  return normal;
}

function readRevision(value, index) {
  const where = 'revisions[' + index + ']';
  object(value, where, ['device', 'board', 'firmwareMin', 'firmwareMax', 'revision', 'channels',
    'maxResidual', 'maxRepeatSpread', 'maxDark']);
  if (!Array.isArray(value.channels) || value.channels.length < 3 || value.channels.length > 16) {
    throw new Error(where + ' requires 3 to 16 channels');
  }
  const channels = value.channels.map((channel, i) => readChannel(channel, i, where));
  if (new Set(channels.map(channel => channel.nm)).size !== channels.length) {
    throw new Error(where + ' contains duplicate wavelengths');
  }
  const firmwareMin = integer(value.firmwareMin, 1, 65535, where + '.firmwareMin');
  const firmwareMax = integer(value.firmwareMax, firmwareMin, 65535, where + '.firmwareMax');
  return {
    device: integer(value.device, 1, 0xffffffff, where + '.device'),
    board: integer(value.board, 1, 65535, where + '.board'),
    firmwareMin,
    firmwareMax,
    revision: integer(value.revision, 1, 65535, where + '.revision'),
    maxResidual: number(value.maxResidual, 1e-6, 4095, where + '.maxResidual'),
    maxRepeatSpread: number(value.maxRepeatSpread, 1e-6, 4095, where + '.maxRepeatSpread'),
    maxDark: integer(value.maxDark, 0, 4094, where + '.maxDark'),
    channels,
    normal: grams(channels)
  };
}

export function loadCalibration(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_CALIBRATION_BYTES) {
    throw new Error('calibration file exceeds the input limit');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const parsed = JSON.parse(decoder.decode(bytes));
  object(parsed, 'calibration', ['schema', 'revisions']);
  if (parsed.schema !== 1 || !Array.isArray(parsed.revisions) ||
      parsed.revisions.length === 0 || parsed.revisions.length > MAX_REVISIONS) {
    throw new Error('expected a schema 1 calibration with up to 128 revisions');
  }
  const catalog = new Map();
  for (const [index, value] of parsed.revisions.entries()) {
    const revision = readRevision(value, index);
    const key = revision.device + ':' + revision.board + ':' + revision.revision;
    const versions = catalog.get(key) ?? [];
    if (versions.some(other => other.firmwareMin <= revision.firmwareMax &&
        revision.firmwareMin <= other.firmwareMax)) {
      throw new Error('overlapping calibration firmware applicability for ' + key);
    }
    versions.push(revision);
    catalog.set(key, versions);
  }
  return catalog;
}

export function selectCalibration(catalog, identity, revision) {
  const key = identity.device + ':' + identity.board + ':' + revision;
  const versions = catalog.get(key) ?? [];
  return versions.find(value => value.firmwareMin <= identity.firmware &&
    identity.firmware <= value.firmwareMax) ?? null;
}
