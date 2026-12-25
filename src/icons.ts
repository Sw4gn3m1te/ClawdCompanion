// Inline SVG icons on one 24-unit grid. Strokes and fills take the text colour; the size comes from
// `.icon` in style.css. Plus and minus are 3 units thick: exactly 2px at the default 16px size.
const svg = (body: string) =>
  `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const icons = {
  gear: svg(
    '<circle cx="12" cy="12" r="5.6" stroke-width="4"/>' +
      '<path stroke-width="4" stroke-linecap="butt" d="M18.4 12L22.4 12M16.53 16.53L19.35 19.35M12 18.4L12 22.4M7.475 16.53L4.646 19.35M5.6 12L1.6 12M7.475 7.475L4.646 4.646M12 5.6L12 1.6M16.53 7.475L19.35 4.646"/>',
  ),
  reload: svg(
    '<path d="M6.6 6.7A7.8 7.8 0 1 1 4.2 12.6"/>' +
      '<path stroke-width="1.2" fill="currentColor" d="M3.6 3.4v6.6h6.6Z"/>',
  ),
  close: svg('<path d="M5.2 5.2l13.6 13.6M18.8 5.2L5.2 18.8"/>'),
  sun: svg(
    '<circle cx="12" cy="12" r="4.4" fill="currentColor" stroke="none"/>' +
      '<path stroke-width="2.4" d="M19.8 12L22 12M17.52 17.52L19.07 19.07M12 19.8L12 22M6.485 17.52L4.929 19.07M4.2 12L2 12M6.485 6.485L4.929 4.929M12 4.2L12 2M17.52 6.485L19.07 4.929"/>',
  ),
  moon: svg('<path stroke-width="1.2" fill="currentColor" d="M20.2 14.6A8.8 8.8 0 1 1 9.4 3.8a7.2 7.2 0 0 0 10.8 10.8Z"/>'),
  plus: svg('<path stroke-width="3" d="M12 6v12M6 12h12"/>'),
  minus: svg('<path stroke-width="3" d="M6 12h12"/>'),
  chevron: svg('<path d="M9 5.5l6.5 6.5L9 18.5"/>'),
};
export type IconName = keyof typeof icons;
