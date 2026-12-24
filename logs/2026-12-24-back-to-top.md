# 2026-12-24 — Back-to-top floating button

## Symptom / request

"any page which goes more then a scroll should have an option on
bottom right of screen to go to top."

## Change

New app-level `components/backToTop.js`, initialized once in
main.js startApp(): fixed circular button bottom-right (theme vars,
z-index 70), appears after ~400px of scroll, smooth-scrolls the scroll
host to top; hides at top and on short pages. CSS in app.css.

## Commands

    go build -o build/llama-swap . ; ui-selftest   # 194/194

## Verification

194/194 selftests (hidden at top → visible at 1200px → click returns
scrollTop < 50 → hides).

## Notes

Two environment facts the first version missed, both caught by the new
selftest:
- The app scrolls `.app-main` (100vh shell, overflow auto), NOT the
  window — the module resolves that container with a document
  fallback.
- Document scrolling fires scroll events on `document`, not on
  `document.scrollingElement` — listen accordingly.
- Selftest needs a temporary 2500px spacer: earlier groups remove
  their components, leaving the page unscrollable, so scrollTo(1200)
  clamps to 0 and the button never appears.
