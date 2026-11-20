// Streaks' day boundary is local wall time, not the server's midnight.
export function habitDay(now = new Date(), timezone = 'Asia/Shanghai', dayStart = '00:00') {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(dayStart)) throw new Error('INVALID_DAY_START');
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23',
  }).formatToParts(new Date(now)).map(x => [x.type,x.value]));
  let date = `${p.year}-${p.month}-${p.day}`;
  if (`${p.hour}:${p.minute}` < dayStart) date = new Date(Date.parse(`${date}T12:00:00Z`) - 86400000).toISOString().slice(0,10);
  return date;
}

export function validDay(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(`${value}T12:00:00Z`)) && new Date(`${value}T12:00:00Z`).toISOString().slice(0,10) === value;
}

export function dayOffset(value, count) {
  if (!validDay(value)) throw new Error('INVALID_HABIT_DAY');
  return new Date(Date.parse(`${value}T12:00:00Z`) + count * 86400000).toISOString().slice(0,10);
}
