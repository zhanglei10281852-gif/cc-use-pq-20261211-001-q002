const NOMINAL_EXPOSURE_US = 1000;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2) {
    return sorted[middle];
  }
  return (sorted[middle - 1] + sorted[middle]) / 2;
}

function rounded(value) {
  return Math.round(value * 1e6) / 1e6;
}

function channelSignal(channel, index, dark, lights, scale, calibration) {
  const signals = lights.map(pass => (pass.readings[index] - dark) * scale);
  const spread = Math.max(...signals) - Math.min(...signals);
  const flags = [];
  if (dark > calibration.maxDark) {
    flags.push('dark-high');
  }
  if (dark >= channel.saturation || lights.some(pass => pass.readings[index] >= channel.saturation)) {
    flags.push('saturated');
  }
  if (spread > calibration.maxRepeatSpread) {
    flags.push('unstable-repeats');
  }
  return { nm: channel.nm, signal: median(signals), spread, dark, flags };
}

function weightedError(signals, channels, x, y) {
  let error = 0;
  for (const [i, channel] of channels.entries()) {
    const [a, b] = channel.response;
    const diff = signals[i].signal - a * x - b * y;
    error += channel.weight * diff * diff;
  }
  return error;
}

function fit(signals, calibration) {
  let rhsX = 0;
  let rhsY = 0;
  let totalWeight = 0;
  for (const [i, channel] of calibration.channels.entries()) {
    const weighted = signals[i].signal * channel.weight;
    rhsX += weighted * channel.response[0];
    rhsY += weighted * channel.response[1];
    totalWeight += channel.weight;
  }
  const { xx, xy, yy, det } = calibration.normal;
  const x = (yy * rhsX - xy * rhsY) / det;
  const y = (xx * rhsY - xy * rhsX) / det;
  const candidates = [
    [0, 0],
    [Math.max(0, rhsX / xx), 0],
    [0, Math.max(0, rhsY / yy)]
  ];
  if (x >= 0 && y >= 0) {
    candidates.push([x, y]);
  }
  let best = { error: Infinity, x: 0, y: 0 };
  for (const [candidateX, candidateY] of candidates) {
    const error = weightedError(signals, calibration.channels, candidateX, candidateY);
    if (error < best.error) {
      best = { error, x: candidateX, y: candidateY };
    }
  }
  return {
    dissolvedProxy: rounded(best.x),
    scatteringProxy: rounded(best.y),
    residual: Math.sqrt(best.error / totalWeight)
  };
}

export function estimateSpectrum(cycle, calibration) {
  const scale = NOMINAL_EXPOSURE_US / cycle.exposureUs;
  const [dark, ...lights] = cycle.passes;
  if (!dark || lights.length !== cycle.repeats ||
      cycle.passes.some((pass, index) => pass.pass !== index ||
        pass.readings.length !== calibration.channels.length)) {
    throw new Error('estimator requires a complete ordered sampling window');
  }
  const signals = calibration.channels.map((channel, index) =>
    channelSignal(channel, index, dark.readings[index], lights, scale, calibration));
  const flags = [...new Set(signals.flatMap(signal => signal.flags))].sort();
  const channels = signals.map(signal => ({
    ...signal,
    signal: rounded(signal.signal),
    spread: rounded(signal.spread),
  }));
  if (flags.length > 0) {
    return { status: 'rejected', flags, channels, value: null, residual: null };
  }
  const { residual, ...value } = fit(signals, calibration);
  if (residual > calibration.maxResidual) {
    return { status: 'rejected', flags: ['model-residual'], channels, value: null, residual: rounded(residual) };
  }
  return { status: 'usable', flags, channels, value, residual: rounded(residual) };
}
