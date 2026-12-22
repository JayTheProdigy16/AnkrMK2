/** Follow a growing transcript until the viewport actually scrolls up. A wheel event alone
 * can belong to a nested output, or arrive when there isn't anything to scroll yet. */
export function followBottom(view: HTMLElement, content: HTMLElement, onAway?: (away: boolean) => void) {
  let pinned = true;
  let lastTop = 0;
  let lastEnd = 0;
  const pin = (value: boolean) => {
    if (value !== pinned) { pinned = value; onAway?.(!value); }
  };
  const jump = () => {
    pin(true);
    lastEnd = view.scrollHeight - view.clientHeight;
    view.scrollTop = view.scrollHeight;
    lastTop = view.scrollTop;
  };
  const scroll = () => {
    // The bottom can move between writing scrollTop and receiving the queued scroll event.
    // Only a real upward movement can release the pin. Allow for fractional zoom rounding.
    const top = view.scrollTop;
    const end = view.scrollHeight - view.clientHeight;
    // A new chunk can land in the same frame that the user reached the previous end.
    if (!pinned && top > lastTop && top >= lastEnd - 2 && end > top + 2) return jump();
    if (end - top <= 2) pin(true);
    else if (top < lastTop - 1) pin(false);
    lastTop = top;
    lastEnd = end;
  };
  const resize = new ResizeObserver(() => {
    if (pinned) jump();
    else scroll(); // Folding or enlarging the pane may have brought the end back into view.
  });
  resize.observe(view);
  resize.observe(content);
  view.addEventListener('scroll', scroll);
  jump();
  return {
    jump,
    disconnect() { resize.disconnect(); view.removeEventListener('scroll', scroll); },
  };
}
