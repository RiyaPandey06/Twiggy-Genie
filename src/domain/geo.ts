const SPEED_KMPH = 20;
export function km(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const r = Math.PI / 180;
  const h = Math.sin(((bLat - aLat) * r) / 2) ** 2 +
    Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(((bLng - aLng) * r) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
export const etaMinutes = (prepMin: number, distKm: number) => Math.ceil(prepMin + (distKm / SPEED_KMPH) * 60);

/** Opening hours are IST; windows may cross midnight. */
export function isOpen(r: { is_open: boolean; open_time: string | null; close_time: string | null }, now: number): boolean {
  if (!r.is_open) return false;
  if (!r.open_time || !r.close_time || process.env.ENFORCE_OPEN_HOURS === 'false') return true;
  const ist = new Date(now + 5.5 * 3600_000);
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const parse = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + (m || 0); };
  const open = parse(r.open_time), close = parse(r.close_time);
  if (open === close) return true;
  return open < close ? mins >= open && mins < close : mins >= open || mins < close;
}
