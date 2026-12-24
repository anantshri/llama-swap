// Back-to-top floating button (app-level): appears once the page is
// scrolled beyond a threshold and smooth-scrolls back to the top on
// click. One instance for every route. The app's scroll host is the
// `.app-main` container (100vh shell with overflow:auto), not the window.
import { el } from "../dom.js";

// Show the button after roughly half a viewport of scrolling — enough to
// be "more than a scroll" without flashing on tiny adjustments.
const SHOW_AFTER_PX = 400;

export function initBackToTop() {
  if (document.getElementById("back-to-top")) return;

  const btn = el(`
    <button id="back-to-top" class="back-to-top" type="button" title="Back to top" aria-label="Back to top">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <line x1="12" y1="19" x2="12" y2="5"/>
        <polyline points="5 12 12 5 19 12"/>
      </svg>
    </button>
  `);

  // The scroll host: the app shell's main container, falling back to the
  // document for any layout that scrolls the window itself.
  const scroller = document.querySelector(".app-main") || document.scrollingElement;

  btn.addEventListener("click", () => {
    scroller.scrollTo({ top: 0, behavior: "smooth" });
  });

  // Visibility is a pure function of scroll position; hashchange/resize
  // re-check because navigating (or a viewport change) can shrink the
  // document without a scroll event firing. Document-level scrolling
  // fires its scroll event on `document`, container scrolling on the
  // container itself — listen where the event actually fires.
  const apply = () => {
    btn.classList.toggle("visible", scroller.scrollTop > SHOW_AFTER_PX);
  };
  (scroller === document.scrollingElement ? document : scroller).addEventListener("scroll", apply, { passive: true });
  window.addEventListener("hashchange", apply);
  window.addEventListener("resize", apply);
  apply();

  document.body.appendChild(btn);
}
