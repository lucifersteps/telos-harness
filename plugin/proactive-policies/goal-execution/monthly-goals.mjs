// day_start is midnight in the policy's timezone. Do not convert it to UTC.
export function monthlyGoal(calendars, dayStart) {
  const date = /^(\d{4})-(0[1-9]|1[0-2])-/.exec(dayStart);
  if (!date || !Array.isArray(calendars)) return {state:'unavailable'};
  const [, year, month] = date;
  const ids = new Set();
  for (const list of calendars) {
    if (list?.kind !== 'reminder' || typeof list.id !== 'string' || !list.id.trim() ||
        typeof list.title !== 'string') continue;
    const title = list.title.normalize('NFKC').replace(/\s+/gu, '');
    const match = /^(?:(\d{4})年)?(1[0-2]|0?[1-9])月(?:份)?目标(?:清单)?(?:\([^()]*\))?$/.exec(title);
    if (match && (!match[1] || match[1] === year) && Number(match[2]) === Number(month)) {
      ids.add(list.id);
    }
  }
  if (ids.size !== 1) return {state:ids.size ? 'ambiguous' : 'missing'};
  return {state:'matched', id:[...ids][0]};
}
