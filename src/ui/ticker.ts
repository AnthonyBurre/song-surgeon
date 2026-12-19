// One requestAnimationFrame loop for every animated view. Views register a
// draw callback that returns whether it wants another frame; when nothing is
// animating the loop sleeps, so an idle page costs nothing.

type Frame = (now: number) => boolean;

const views = new Set<Frame>();
let running = false;

function loop(now: number): void {
  let again = false;
  for (const v of views) if (v(now)) again = true;
  if (again) requestAnimationFrame(loop);
  else running = false;
}

export function animate(view: Frame): () => void {
  views.add(view);
  wake();
  return () => views.delete(view);
}

/** Request frames (call after any state change a view should show). */
export function wake(): void {
  if (running) return;
  running = true;
  requestAnimationFrame(loop);
}
