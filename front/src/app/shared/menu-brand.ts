/** Preserve hue and keep white header text readable on light venue colours. */
export function menuBrand(value?: string | null): string {
  const hex = value?.trim();
  if (!hex || !/^#[\da-f]{6}$/i.test(hex)) return '#843c27';
  const rgb = [1,3,5].map(i => parseInt(hex.slice(i,i+2), 16));
  for (let scale = 100; scale > 0; scale -= 5) {
    const channels = rgb.map(v => Math.round(v * scale / 100));
    const [r,g,b] = channels.map(v => v <= 10 ? v / 3294.6 : ((v / 255 + .055) / 1.055) ** 2.4);
    if (.2126*r + .7152*g + .0722*b <= .18) return 'rgb(' + channels.join(',') + ')';
  }
  return '#843c27';
}
