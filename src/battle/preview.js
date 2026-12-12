/** Learned tools still need a compatible signal. Hidden waves expose only their archive. */
export function supportsTechnique(essence, key) {
  if (key === 'calib') return Boolean(essence.ghosts?.length);
  if (key === 'spotlight') return !essence.hidden;
  if (key === 'balance') return Boolean(essence.inputs && essence.weights);
  if (key === 'groups') return !essence.hidden && essence.rows.length > 1;
  if (key === 'budget') return !essence.hidden && !essence.inputs && essence.rows.length === 3
    && Array.isArray(essence.sensitivities) && essence.sensitivities.length === 3;
  return true;
}

export function channelSalience(essence) {
  if (essence.hidden) return [];
  if (!essence.inputs) return essence.rows.flatMap(row => row.values.map(Math.abs));
  return essence.weights.map((_, index) => {
    let peak = 0;
    for (const token of essence.inputs) peak = Math.max(peak, Math.abs(token[index]));
    return peak;
  });
}

/** One public sample has the live packet's shape. Both archives set the ruler,
 * regardless of the forecast; only a committed cast receives the live row. */
export function planningEssence(essence) {
  if (!essence.hidden) return essence;
  return { hidden: true, ghosts: essence.ghosts, rows: [{ label: 'Hidden wave', values: essence.archive.calm }] };
}

/** Keep grid metadata, not the archive sample's reconstructions or score. */
export function hiddenPreview({ cost, packet, rows, view }) {
  const { levels, lo, hi, bits, scale, zero, label, group, source } = rows[0];
  return { cost, packet, rows: [{ levels, lo, hi, bits, scale, zero, label, group, source }], view };
}
