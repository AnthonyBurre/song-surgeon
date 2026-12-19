// Tiny DOM helpers — no framework needed for this app.

type Child = Node | string | number | null | undefined | false;
type Props = Record<string, unknown> & { class?: string; style?: Partial<CSSStyleDeclaration> | string };

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props | null = null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = String(v);
      else if (k === 'style') {
        if (typeof v === 'string') el.setAttribute('style', v);
        else Object.assign(el.style, v);
      } else if (k.startsWith('on') && typeof v === 'function') {
        el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
      } else if (k in el && typeof v !== 'string') {
        (el as unknown as Record<string, unknown>)[k] = v;
      } else {
        el.setAttribute(k, v === true ? '' : String(v));
      }
    }
  }
  append(el, children);
  return el;
}

export function append(el: Element, children: Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
}

export function svg(markup: string, cls = 'icon'): SVGSVGElement {
  const t = document.createElement('template');
  t.innerHTML = markup.trim();
  const el = t.content.firstElementChild as SVGSVGElement;
  el.classList.add(...cls.split(' '));
  return el;
}

const I = (body: string, vb = '0 0 24 24') =>
  `<svg viewBox="${vb}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const icons = {
  play: () => svg(`<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M7 4.8v14.4a1 1 0 0 0 1.5.86l12-7.2a1 1 0 0 0 0-1.72l-12-7.2A1 1 0 0 0 7 4.8z"/></svg>`),
  pause: () => svg(`<svg viewBox="0 0 24 24" aria-hidden="true"><rect fill="currentColor" x="6" y="4.5" width="4" height="15" rx="1.2"/><rect fill="currentColor" x="14" y="4.5" width="4" height="15" rx="1.2"/></svg>`),
  scissors: () => svg(I('<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.1 15.9M14.5 14.5 20 20M8.1 8.1 12 12"/>')),
  download: () => svg(I('<path d="M12 4v11m0 0 4.5-4.5M12 15l-4.5-4.5M5 20h14"/>')),
  upload: () => svg(I('<path d="M12 16V5m0 0 4.5 4.5M12 5 7.5 9.5M5 20h14"/>')),
  merge: () => svg(I('<path d="M6 4v5a6 6 0 0 0 6 6h0a6 6 0 0 1 6 6M18 4v5a6 6 0 0 1-3 5.2"/>')),
  left: () => svg(I('<path d="m15 6-6 6 6 6"/>')),
  right: () => svg(I('<path d="m9 6 6 6-6 6"/>')),
  sparkle: () => svg(I('<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6.3 6.3l2.5 2.5M15.2 15.2l2.5 2.5M6.3 17.7l2.5-2.5M15.2 8.8l2.5-2.5"/>')),
  wand: () => svg(I('<path d="m4 20 11-11m2-5 .8 1.7L19.5 6.5l-1.7.8L17 9l-.8-1.7L14.5 6.5l1.7-.8zM9 3l.5 1L10.5 4.5l-1 .5L9 6l-.5-1-1-.5 1-.5z"/>')),
  x: () => svg(I('<path d="M6 6l12 12M18 6 6 18"/>')),
  plus: () => svg(I('<path d="M12 5v14M5 12h14"/>')),
  check: () => svg(I('<path d="m5 12.5 4.5 4.5L19 7"/>')),
  stop: () => svg(`<svg viewBox="0 0 24 24" aria-hidden="true"><rect fill="currentColor" x="6" y="6" width="12" height="12" rx="2"/></svg>`),
  link: () => svg(I('<path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1"/>')),
  swap: () => svg(I('<path d="M4 8h13m0 0-3.5-3.5M17 8l-3.5 3.5M20 16H7m0 0 3.5-3.5M7 16l3.5 3.5"/>')),
  trash: () => svg(I('<path d="M5 7h14M10 7V4.8h4V7M7 7l1 12.5h8L17 7"/>')),
  layers: () => svg(I('<path d="m12 4 8.5 4.5L12 13 3.5 8.5zM3.5 12.5 12 17l8.5-4.5M3.5 16.5 12 21l8.5-4.5"/>')),
  disc: () => svg(I('<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="2.5"/>')),
  key: () => svg(I('<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4"/><path d="M12 3.5V8M20.5 12H16"/>')),
};

/** A segmented control. */
export function segmented<T extends string | number>(
  options: { value: T; label: string; title?: string }[],
  value: T,
  onChange: (v: T) => void,
  cls = '',
): HTMLElement & { set(v: T): void } {
  const wrap = h('div', { class: `seg ${cls}`, role: 'radiogroup' }) as unknown as HTMLElement & { set(v: T): void };
  const buttons = options.map((o) =>
    h(
      'button',
      {
        type: 'button',
        class: 'seg-btn',
        title: o.title,
        role: 'radio',
        onclick: () => {
          wrap.set(o.value);
          onChange(o.value);
        },
      },
      o.label,
    ),
  );
  wrap.append(...buttons);
  wrap.set = (v: T) => {
    buttons.forEach((b, i) => {
      const on = options[i].value === v;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
    });
  };
  wrap.set(value);
  return wrap;
}

/** Size a canvas to its CSS box at device pixel ratio; returns the 2D context scaled to CSS px. */
export function fitCanvas(canvas: HTMLCanvasElement, w?: number, hgt?: number): CanvasRenderingContext2D {
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const cw = w ?? canvas.clientWidth;
  const ch = hgt ?? canvas.clientHeight;
  const W = Math.max(1, Math.round(cw * dpr));
  const H = Math.max(1, Math.round(ch * dpr));
  if (canvas.width !== W || canvas.height !== H) {
    canvas.width = W;
    canvas.height = H;
  }
  const g = canvas.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  return g;
}

export function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgba(hex: string, a: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r},${g},${b},${a})`;
}
