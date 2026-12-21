export const panelStyles = `
.fleet-panel {
  --fleet-accent: light-dark(#4d6bfe, #8195ff);
  --fleet-press: 160ms ease-out;
  --fleet-hover: 160ms ease-out;
  --fleet-slide: 200ms ease-out;
  --fleet-radius-pill: 999px;
  --fleet-radius-card: 12px;
  --fleet-radius-control: 8px;
  --fleet-radius-notice: 10px;
  --fleet-gap: 8px;
  --fleet-control-height: 32px;
  --fleet-setting-height: 34px;
  --fleet-target-min: 28px;
  --fleet-label-size: .75rem;
  --fleet-caption-size: .75rem;
  --fleet-text: light-dark(#1f2328, #f2f3f5);
  --fleet-muted: light-dark(#585f6b, #b0b6bf);
  --fleet-line: light-dark(rgb(0 0 0 / 8%), rgb(255 255 255 / 10%));
  --fleet-canvas: light-dark(#f7f7f8, #141416);
  --fleet-surface: light-dark(#fff, #1c1c1e);
  --fleet-fill: light-dark(#f0f0f2, #29292c);
  --fleet-tabs-selected: light-dark(#fff, #3b3b40);
  --fleet-material: color-mix(in srgb, var(--fleet-surface) 94%, transparent);
  --fleet-shadow: light-dark(rgb(31 35 40 / 7%), rgb(0 0 0 / 24%));
  --fleet-primary-fill: light-dark(#405ce8, #a2b0ff);
  --fleet-primary-ink: light-dark(#fff, #151936);
  --fleet-accent-text: light-dark(#3953d4, #9caeff);
  --fleet-positive: light-dark(#16764b, #85dfb1);
  --fleet-warning: light-dark(#8f5203, #f3c277);
  --fleet-danger: light-dark(#b22c42, #ff9cac);
  --fleet-selected: color-mix(in srgb, var(--fleet-accent) 6%, var(--fleet-surface));
  --fleet-health-fill: color-mix(in srgb, var(--fleet-warning) 8%, var(--fleet-surface));
  container: fleet-panel / inline-size;
  min-inline-size: 0;
  max-inline-size: 100%;
  max-block-size: var(--fleet-visible-height, 100dvh);
  overflow-wrap: anywhere;
  block-size: 100%;
  min-block-size: 0;
  overflow: auto;
  color: var(--fleet-text);
  background: var(--fleet-canvas);
  font-family: inherit;
  font-size: .8125rem;
  line-height: 1.5;
  font-optical-sizing: auto;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0;
}
/* The DSH theme presenter sets color-scheme on the root, including explicit theme choices. */
:root:not([data-ds-theme-source]) .fleet-panel { color-scheme: light dark; }
.fleet-panel *, .fleet-panel *::before, .fleet-panel *::after { box-sizing: border-box; }
.fleet-panel :is(h1, h2, h3, h4, p) { margin: 0; }
.fleet-panel :is(h1, h2) { font-size: 1.25rem; font-weight: 650; line-height: 1.2; letter-spacing: -.01em; }
.fleet-panel h3 { font-size: .875rem; font-weight: 600; line-height: 1.3; }
.fleet-panel h4 { font-size: var(--fleet-label-size); font-weight: 600; }
.fleet-panel svg { flex: none; }
.fleet-panel :is(button, input, select, textarea) { color: inherit; font: inherit; }
.fleet-panel button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--fleet-gap);
  --fleet-button-fill: var(--fleet-surface);
  --fleet-button-ink: var(--fleet-text);
  --fleet-button-line: var(--fleet-line);
  --fleet-button-scale: .98;
  min-block-size: var(--fleet-control-height);
  padding: .25rem .75rem;
  border: 1px solid var(--fleet-button-line);
  border-radius: var(--fleet-radius-control);
  background: var(--fleet-button-fill);
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  touch-action: manipulation;
  transition: transform var(--fleet-press), background-color var(--fleet-hover);
}
.fleet-panel button:disabled { opacity: .5; cursor: default; }
.fleet-panel :focus-visible {
  outline: 2px solid var(--fleet-accent);
  outline-offset: 2px;
}
.fleet-panel :is(input:not([type="checkbox"]), select, textarea) {
  min-width: 0;
  padding: 4px 8px;
  border: 1px solid var(--fleet-line);
  border-radius: var(--fleet-radius-control);
  background: var(--fleet-surface);
}
.fleet-panel :is(input:not([type="checkbox"]), select) { min-block-size: var(--fleet-control-height); }
.fleet-panel input[type="checkbox"] { accent-color: var(--fleet-accent); }
.fleet-panel textarea { resize: vertical; }
.fleet-panel .fleet-primary {
  --fleet-button-fill: var(--fleet-primary-fill);
  --fleet-button-ink: var(--fleet-primary-ink);
  --fleet-button-line: transparent;
  color: var(--fleet-primary-ink);
}
.fleet-panel .fleet-danger-button { color: var(--fleet-danger); }
.fleet-panel .fleet-icon-button {
  --fleet-button-fill: transparent;
  --fleet-button-line: transparent;
  --fleet-button-scale: .94;
  inline-size: var(--fleet-target-min);
  min-block-size: var(--fleet-target-min);
  padding: 0;
}
.fleet-panel .fleet-muted { color: var(--fleet-muted); }
.fleet-panel .fleet-error { color: var(--fleet-danger); }
.fleet-panel .fleet-error-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: .5rem;
  padding: .5rem .75rem;
  border: 1px solid var(--fleet-line);
  border-radius: var(--fleet-radius-control);
  color: var(--fleet-danger);
  background: color-mix(in srgb, var(--fleet-danger) 7%, var(--fleet-surface));
}
.fleet-panel .fleet-wrap { white-space: pre-wrap; overflow-wrap: anywhere; }
.fleet-panel .fleet-ellipsis { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fleet-panel .fleet-contrast-label { display: none; }
.fleet-panel .fleet-visually-hidden { position: absolute; inline-size: 1px; block-size: 1px; clip-path: inset(50%); overflow: hidden; }
.fleet-panel [data-tone="positive"] { --fleet-tone: var(--fleet-positive); }
.fleet-panel [data-tone="warning"] { --fleet-tone: var(--fleet-warning); }
.fleet-panel [data-tone="danger"] { --fleet-tone: var(--fleet-danger); }
.fleet-panel [data-tone="neutral"] { --fleet-tone: var(--fleet-muted); }
.fleet-panel [data-tone="accent"] { --fleet-tone: var(--fleet-accent); }

.fleet-panel .fleet-shell {
  display: flex;
  flex-direction: column;
  gap: .75rem;
  width: min(100%, 78rem);
  height: 100%;
  margin-inline: auto;
  padding: 16px;
}
.fleet-panel .fleet-chrome {
  border: 1px solid var(--fleet-line);
  background: var(--fleet-material);
  backdrop-filter: blur(16px) saturate(140%);
  position: relative;
  z-index: 3;
  flex: none;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--fleet-gap);
  padding: .75rem 1rem;
  border-radius: var(--fleet-radius-card);
}
.fleet-panel :is(.fleet-header-main, .fleet-header-actions, .fleet-load) {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
}
.fleet-panel .fleet-header { display: grid; align-items: stretch; gap: 8px; min-inline-size: 0; }
.fleet-panel .fleet-header-main { justify-content: space-between; gap: .5rem 1rem; min-inline-size: 0; }
.fleet-panel .fleet-header-actions { gap: .5rem; }
.fleet-panel .fleet-sea {
  --fleet-sea-sky: #55B7EF;
  --fleet-sea-blue: #146FE4;
  --fleet-sea-deep: #0F348C;
  position: relative;
  overflow: hidden;
  min-inline-size: 0;
  block-size: 56px;
  margin-inline: -2px;
  border: 1px solid color-mix(in srgb, var(--fleet-sea-blue) 12%, transparent);
  border-radius: 10px;
  background:
    radial-gradient(130% 180% at 10% 120%, color-mix(in srgb, var(--fleet-sea-sky) 26%, transparent) 0%, transparent 60%),
    radial-gradient(90% 140% at 95% 110%, color-mix(in srgb, var(--fleet-sea-blue) 18%, transparent) 0%, transparent 65%),
    linear-gradient(105deg, color-mix(in srgb, var(--fleet-sea-sky) 16%, transparent) 0%, color-mix(in srgb, var(--fleet-sea-blue) 7%, transparent) 55%, transparent 100%);
  box-shadow: inset 0 1px 0 light-dark(rgb(255 255 255 / 45%), rgb(255 255 255 / 8%));
  mask-image: linear-gradient(90deg, transparent 0%, #000 4%, #000 96%, transparent 100%);
  -webkit-mask-image: linear-gradient(90deg, transparent 0%, #000 4%, #000 96%, transparent 100%);
  pointer-events: none;
}
.fleet-panel .fleet-sea-track {
  position: absolute;
  inset-inline: 0;
  display: flex;
  inline-size: max-content;
  white-space: pre;
  font-family: "SFMono-Regular", ui-monospace, Menlo, Consolas, "Liberation Mono", monospace;
  font-variant-ligatures: none;
  letter-spacing: .06em;
  line-height: 1;
  will-change: transform;
  animation: fleet-sea-drift var(--fleet-sea-duration, 36s) linear infinite;
  animation-delay: var(--fleet-sea-delay, 0s);
  animation-direction: var(--fleet-sea-direction, normal);
}
.fleet-panel .fleet-sea-copy {
  flex: none;
  display: block;
  background: linear-gradient(100deg, var(--fleet-sea-sky) 0%, var(--fleet-sea-blue) 48%, var(--fleet-sea-deep) 100%);
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  -webkit-text-fill-color: transparent;
  animation: fleet-sea-bob var(--fleet-sea-bob, 5.8s) ease-in-out infinite alternate;
}
.fleet-panel .fleet-sea-fish-a { top: 6px; font-size: 13px; font-weight: 700; opacity: .94; --fleet-sea-duration: 32s; --fleet-sea-delay: -7s; --fleet-sea-bob: 5.2s; }
.fleet-panel .fleet-sea-fish-b { top: 20px; font-size: 11px; opacity: .55; --fleet-sea-duration: 46s; --fleet-sea-delay: -19s; --fleet-sea-direction: reverse; --fleet-sea-bob: 6.4s; }
.fleet-panel .fleet-sea-wave-a { top: 32px; font-size: 13px; opacity: .52; --fleet-sea-duration: 28s; --fleet-sea-delay: -5s; --fleet-sea-bob: 4.6s; }
.fleet-panel .fleet-sea-wave-b { top: 43px; font-size: 12px; opacity: .38; --fleet-sea-duration: 20s; --fleet-sea-delay: -3s; --fleet-sea-direction: reverse; --fleet-sea-bob: 3.8s; }
@keyframes fleet-sea-drift {
  from { transform: translate3d(0, 0, 0); }
  to { transform: translate3d(-50%, 0, 0); }
}
@keyframes fleet-sea-bob {
  from { transform: translate3d(0, 0, 0); }
  to { transform: translate3d(0, -1.5px, 0); }
}
.fleet-panel .fleet-eyebrow {
  color: var(--fleet-muted);
  font-size: var(--fleet-caption-size);
  font-weight: 600;
  letter-spacing: .08em;
  line-height: 1.35;
  text-transform: uppercase;
  margin-block-end: 4px;
}
.fleet-panel .fleet-load { gap: 4px; color: var(--fleet-muted); font-size: var(--fleet-label-size); }
.fleet-panel .fleet-load span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  border-radius: var(--fleet-radius-pill);
  background: var(--fleet-fill);
  white-space: nowrap;
}
.fleet-panel .fleet-load b { color: var(--fleet-text); }
.fleet-panel :is(.fleet-group-dot, .fleet-health-dot), .fleet-panel .fleet-health-issue::before {
  inline-size: 6px;
  block-size: 6px;
  flex: none;
  border-radius: var(--fleet-radius-pill);
  background: var(--fleet-tone, var(--fleet-warning));
  content: '';
}
.fleet-panel .fleet-health-notice {
  display: flex;
  flex-wrap: wrap;
  min-inline-size: 0;
  gap: 0 16px;
  padding: 4px 12px;
  border-radius: var(--fleet-radius-notice);
  background: var(--fleet-health-fill);
  color: var(--fleet-warning);
}
.fleet-panel .fleet-health-notice .fleet-health-issue {
  --fleet-button-fill: var(--fleet-health-fill);
  --fleet-button-ink: var(--fleet-warning);
  --fleet-button-line: transparent;
  display: inline-flex;
  align-items: center;
  gap: var(--fleet-gap);
  min-inline-size: 0;
  max-inline-size: 100%;
  min-block-size: var(--fleet-target-min);
  padding: 0;
  font-size: var(--fleet-label-size);
  font-weight: 500;
  text-align: start;
}
.fleet-panel .fleet-health-notice button:hover { text-decoration: underline; }
.fleet-panel .fleet-selection-hint { color: var(--fleet-muted); font-size: .75rem; }
.fleet-panel .fleet-pause[data-paused] { color: var(--fleet-warning); }
.fleet-panel .fleet-tabs {
  position: relative;
  isolation: isolate;
  display: grid;
  justify-self: start;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  padding: 4px;
  border-radius: var(--fleet-radius-card);
  background: var(--fleet-fill);
}
.fleet-panel .fleet-tabs::before {
  position: absolute;
  z-index: -1;
  inset-block: 4px;
  inset-inline-start: 4px;
  inline-size: calc((100% - 8px) / 3);
  border: 1px solid var(--fleet-line);
  border-radius: var(--fleet-radius-control);
  background: var(--fleet-tabs-selected);
  box-shadow: 0 1px 2px var(--fleet-shadow);
  content: '';
  transition: transform var(--fleet-slide);
}
.fleet-panel .fleet-tabs[data-tab="tickets"]::before { transform: translateX(100%); }
.fleet-panel .fleet-tabs[data-tab="settings"]::before { transform: translateX(200%); }
.fleet-panel .fleet-tabs[data-tab="tickets"]:dir(rtl)::before { transform: translateX(-100%); }
.fleet-panel .fleet-tabs[data-tab="settings"]:dir(rtl)::before { transform: translateX(-200%); }
.fleet-panel .fleet-tabs button {
  --fleet-button-fill: transparent;
  --fleet-button-line: transparent;
  color: var(--fleet-muted);
}
.fleet-panel .fleet-tabs button[aria-selected="true"] { color: var(--fleet-text); }
.fleet-panel .fleet-count {
  display: inline-flex;
  justify-content: center;
  min-inline-size: 1.25rem;
  padding-inline: 4px;
  border-radius: var(--fleet-radius-pill);
  background: var(--fleet-fill);
  font-size: var(--fleet-caption-size);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.fleet-panel .fleet-scope {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fleet-gap);
  flex-basis: 100%;
  min-inline-size: 0;
}
.fleet-panel .fleet-scope button { flex: none; color: var(--fleet-accent-text); }
.fleet-panel .fleet-filters {
  display: flex;
  flex-wrap: wrap;
  gap: var(--fleet-gap);
  min-width: 0;
}
.fleet-panel :is(.fleet-search, .fleet-select) {
  display: inline-flex;
  align-items: center;
  gap: var(--fleet-gap);
  min-block-size: var(--fleet-control-height);
  min-width: 0;
  max-inline-size: 100%;
  padding-inline: .75rem;
  border: 1px solid var(--fleet-line);
  border-radius: var(--fleet-radius-control);
  color: var(--fleet-muted);
  background: var(--fleet-surface);
  transition: background-color var(--fleet-hover), border-color var(--fleet-hover);
}
.fleet-panel .fleet-filters :is(input, select) {
  min-inline-size: 0;
  min-block-size: calc(var(--fleet-control-height) - 2px);
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--fleet-text);
}
.fleet-panel .fleet-search input { inline-size: 12rem; max-inline-size: 100%; }
.fleet-panel .fleet-filters label:has(:focus-visible) { outline: 2px solid var(--fleet-accent); outline-offset: 2px; }
.fleet-panel .fleet-filters label:has(:focus-visible) :focus-visible { outline: none; }
.fleet-panel .fleet-search svg { width: 1rem; }

.fleet-panel .fleet-grid {
  display: grid;
  grid-template-columns: minmax(19rem, 5fr) minmax(0, 7fr);
  grid-template-rows: minmax(0, 1fr);
  gap: 16px;
  flex: 1;
  min-block-size: 0;
}
.fleet-panel .fleet-grid:not(:has(.fleet-detail)) { grid-template-columns: minmax(0, 1fr); }
.fleet-panel .fleet-list, .fleet-panel .fleet-detail { min-width: 0; min-height: 0; }
.fleet-panel .fleet-list { display: flex; flex-direction: column; gap: .5rem; }
.fleet-panel .fleet-batch {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: .5rem;
  padding-inline: .25rem;
  font-size: .8125rem;
}
.fleet-panel :is(.fleet-batch, .fleet-ticket-row) > label {
  display: flex;
  align-items: center;
  justify-content: center;
  min-inline-size: var(--fleet-target-min);
  min-block-size: var(--fleet-target-min);
  gap: .375rem;
  cursor: pointer;
}
.fleet-panel .fleet-ticket-row { display: grid; grid-template-columns: auto minmax(0, 1fr); }
.fleet-panel .fleet-ticket-row + .fleet-ticket-row { margin-block-start: 10px; }
.fleet-panel [role="listbox"] {
  min-block-size: 0;
  padding: .25rem;
  overflow: auto;
  border-radius: var(--fleet-radius-card);
  scrollbar-width: thin;
  scroll-padding-block: 2.5rem 1rem;
}
.fleet-panel [role="group"] + [role="group"] { margin-block-start: .5rem; }
.fleet-panel .fleet-group-heading {
  position: sticky;
  z-index: 1;
  inset-block-start: -.25rem;
  display: flex;
  align-items: center;
  gap: .5rem;
  margin-block-end: .25rem;
  padding: 4px 12px;
  background: var(--fleet-canvas);
  color: var(--fleet-muted);
  font-size: var(--fleet-label-size);
  font-weight: 600;
}
.fleet-panel .fleet-group-heading::after {
  position: absolute;
  inset: 100% 0 auto;
  block-size: .25rem;
  background: linear-gradient(var(--fleet-canvas), transparent);
  content: '';
  pointer-events: none;
}

.fleet-panel .fleet-ticket {
  position: relative;
  display: grid;
  grid-template-columns: 54px minmax(0, 1fr);
  grid-template-rows: auto auto;
  align-content: center;
  align-items: center;
  gap: 8px 12px;
  min-block-size: 88px;
  padding: 16px;
  border: 1px solid var(--fleet-line);
  border-radius: var(--fleet-radius-card);
  background: var(--fleet-surface);
  cursor: pointer;
  touch-action: manipulation;
  transition: transform var(--fleet-press), background-color var(--fleet-hover), border-color var(--fleet-hover);
}
.fleet-panel .fleet-ticket[aria-selected="true"] {
  border-color: var(--fleet-accent);
  background: var(--fleet-selected);
}
.fleet-panel .fleet-agent-logo {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  overflow: visible;
  color: var(--fleet-muted);
  font-weight: 650;
}
.fleet-panel .fleet-agent-logo img {
  width: auto;
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  image-rendering: auto;
  background: light-dark(transparent, #fff);
  border-radius: 20%;
}
.fleet-panel .fleet-ticket > .fleet-agent-logo { grid-row: 1 / span 2; }
@media (hover: hover) {
  .fleet-panel button:not(:disabled):hover {
    background-color: color-mix(in srgb, var(--fleet-button-fill), var(--fleet-button-ink) 5%);
  }
  .fleet-panel .fleet-ticket:not([aria-selected="true"]):hover { background-color: var(--fleet-canvas); }
  .fleet-panel summary:hover { color: var(--fleet-accent-text); }
  .fleet-panel :is(.fleet-search, .fleet-select):hover { border-color: color-mix(in srgb, var(--fleet-text) 22%, var(--fleet-line)); }
}
.fleet-panel button:not(:disabled):active {
  transform: scale(var(--fleet-button-scale));
  background-color: color-mix(in srgb, var(--fleet-button-fill), var(--fleet-button-ink) 10%);
  transition-duration: 100ms;
}
.fleet-panel :is(button:not(:disabled), .fleet-ticket):active { transition: none; }
.fleet-panel .fleet-ticket:active { transform: scale(.995); }
.fleet-panel :is(summary, a):active { color: var(--fleet-accent-text); opacity: .72; }
.fleet-panel .fleet-select:active { background: var(--fleet-fill); }
.fleet-panel [role="listbox"]:focus-visible { outline-offset: -2px; }
.fleet-panel [role="listbox"]:focus-visible:has([aria-selected="true"]) { outline: none; }
.fleet-panel [role="listbox"]:focus-visible .fleet-ticket[aria-selected="true"] { outline: 2px solid var(--fleet-accent); outline-offset: 2px; }
.fleet-panel :is(.fleet-ticket-top, .fleet-ticket-meta, .fleet-meta) {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: var(--fleet-gap);
}
.fleet-panel .fleet-ticket-top { justify-content: space-between; min-block-size: 1.5rem; }
.fleet-panel .fleet-ticket-top strong { font-size: .875rem; font-weight: 600; line-height: 1.4; }
.fleet-panel .fleet-ticket-summary { grid-column: 2; font-size: .8125rem; }
.fleet-panel .fleet-ticket-meta { flex-wrap: wrap; gap: 6px 8px; min-block-size: 1.125rem; color: var(--fleet-muted); font-size: .75rem; }
.fleet-panel .fleet-state:has(.fleet-fallback) { max-inline-size: 100%; white-space: normal; }
.fleet-panel .fleet-fallback { margin-inline-start: 4px; color: var(--fleet-muted); }
.fleet-panel .fleet-ticket-meta > span + span:not(.fleet-state):not(.fleet-executor)::before {
  margin-inline-end: 4px;
  color: var(--fleet-muted);
  content: '·';
}
.fleet-panel .fleet-elapsed { flex: none; white-space: nowrap; }
.fleet-panel .fleet-state {
  flex: none;
  max-inline-size: 65%;
  overflow: hidden;
  color: var(--fleet-tone);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fleet-panel :is(.fleet-pill, .fleet-tag, .fleet-executor) {
  flex: none;
  padding: 3px 10px;
  border-radius: 9999px;
  corner-shape: round;
  max-inline-size: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: .75rem;
  font-weight: 600;
  line-height: 1.35;
}
.fleet-panel .fleet-pill { border: 1px solid color-mix(in srgb, var(--fleet-tone) 22%, transparent); background: color-mix(in srgb, var(--fleet-tone) 12%, var(--fleet-surface)); color: var(--fleet-tone); }
.fleet-panel .fleet-state.fleet-pill { display: inline-flex; align-items: center; border-radius: 9999px; line-height: 1.35; }
.fleet-panel .fleet-executor { border: 1px solid var(--fleet-line); }
.fleet-panel :is(.fleet-tag, code, pre) { font-family: ui-monospace, monospace; }
.fleet-panel :is(.fleet-tag, .fleet-executor) { background: var(--fleet-fill); color: var(--fleet-muted); }
.fleet-panel .fleet-pagination {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: .5rem;
  padding: .25rem .25rem 0;
  color: var(--fleet-muted);
  font-size: .75rem;
}
.fleet-panel .fleet-pagination div { display: flex; gap: .5rem; }
.fleet-panel .fleet-empty {
  display: grid;
  justify-items: center;
  align-content: center;
  gap: var(--fleet-gap);
  min-block-size: 12rem;
  padding: 1rem;
  border: 1px solid var(--fleet-line);
  border-radius: var(--fleet-radius-card);
  background: var(--fleet-surface);
  text-align: center;
}
.fleet-panel .fleet-empty strong { font-size: .875rem; font-weight: 600; }
.fleet-panel :is(.fleet-empty-icon, .fleet-question-icon) {
  display: grid;
  place-items: center;
  flex: none;
  inline-size: 2.5rem;
  block-size: 2.5rem;
  border-radius: var(--fleet-radius-control);
  color: var(--fleet-accent);
  background: color-mix(in srgb, var(--fleet-accent) 10%, var(--fleet-surface));
}
.fleet-panel :is(.fleet-empty-icon, .fleet-empty-agents) { margin-block-end: .25rem; }
.fleet-panel .fleet-empty-agents { display: flex; gap: 16px; }
.fleet-panel .fleet-empty p { color: var(--fleet-muted); font-size: var(--fleet-label-size); }
.fleet-panel .fleet-skeletons { display: grid; gap: .5rem; }
.fleet-panel .fleet-skeleton {
  display: grid;
  align-content: center;
  gap: .5rem;
  block-size: 84px;
  padding: 14px 16px;
  border-radius: var(--fleet-radius-card);
  background: var(--fleet-surface);
}
.fleet-panel .fleet-skeleton span {
  inline-size: 65%;
  block-size: .5rem;
  border-radius: var(--fleet-radius-pill);
  background: var(--fleet-fill);
}
.fleet-panel .fleet-skeleton span + span { inline-size: 40%; }

.fleet-panel .fleet-detail { overflow: auto; scrollbar-width: thin; }
.fleet-panel .fleet-detail-body {
  min-width: 0;
  border: 1px solid var(--fleet-line);
  border-radius: var(--fleet-radius-card);
  background: var(--fleet-surface);
}
.fleet-panel .fleet-detail-header {
  position: sticky;
  z-index: 2;
  inset-block-start: 0;
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 1rem;
  padding: 1rem 1.25rem 1rem;
  border-radius: var(--fleet-radius-card) var(--fleet-radius-card) 0 0;
  background: var(--fleet-surface);
}
.fleet-panel .fleet-detail-header::after {
  position: absolute;
  inset: 100% 1rem auto;
  block-size: .5rem;
  background: linear-gradient(var(--fleet-surface), transparent);
  content: '';
  pointer-events: none;
}
.fleet-panel .fleet-detail-identity {
  display: flex;
  align-items: center;
  gap: 1rem;
  flex: 1 1 16rem;
  min-width: 0;
}
.fleet-panel .fleet-detail-title { min-width: 0; }
.fleet-panel .fleet-detail-header h2 { margin-block-end: 10px; font-size: 1.125rem; font-weight: 600; line-height: 1.35; overflow-wrap: anywhere; }
.fleet-panel .fleet-meta { flex-wrap: wrap; color: var(--fleet-muted); font-size: var(--fleet-label-size); }
.fleet-panel .fleet-detail-content { display: grid; gap: 16px; min-width: 0; padding: 8px 16px 16px; }
.fleet-panel .fleet-detail-context {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
  color: var(--fleet-muted);
  font-size: .75rem;
  overflow-wrap: anywhere;
}
.fleet-panel .fleet-detail-context > span + span::before { margin-inline-end: 8px; content: '·'; }
.fleet-panel :is(.fleet-prompt, .fleet-execution-config) { flex-basis: 100%; }
.fleet-panel :is(.fleet-question, .fleet-missing, .fleet-follow-up) {
  display: grid;
  gap: .5rem;
  padding: .75rem;
  border-radius: var(--fleet-radius-control);
  background: color-mix(in srgb, var(--fleet-tone) 7%, var(--fleet-surface));
}
.fleet-panel .fleet-question-heading { display: flex; align-items: center; gap: .5rem; font-weight: 650; }
.fleet-panel .fleet-question-icon { inline-size: 1.75rem; block-size: 1.75rem; color: var(--fleet-tone); }
.fleet-panel .fleet-question ul { display: grid; gap: .25rem; margin: 0; padding: 0; list-style: none; }
.fleet-panel .fleet-question li button { max-inline-size: 100%; white-space: pre-wrap; overflow-wrap: anywhere; text-align: start; }
.fleet-panel :is(.fleet-question, .fleet-follow-up) .fleet-form-actions { margin: 0; }
.fleet-panel .fleet-question .fleet-error:empty { display: none; }
.fleet-panel :is(.fleet-report, .fleet-report-section, .fleet-events) { min-width: 0; border-block-start: 1px solid var(--fleet-line); }
.fleet-panel .fleet-report { display: grid; gap: 16px; padding-block-start: 16px; }
.fleet-panel :is(.fleet-report-summary, .fleet-report-section) { display: grid; gap: .5rem; }
.fleet-panel .fleet-report-section { padding-block-start: 16px; }
.fleet-panel .fleet-review-status { color: var(--fleet-muted); font-size: .75rem; }
.fleet-review { overflow-wrap: anywhere; }
.fleet-review ol { margin: 0; padding-inline-start: 1.25rem; }
.fleet-review li + li { margin-block-start: .75rem; }
.fleet-plan { display: grid; gap: .625rem; min-width: 0; overflow-wrap: anywhere; margin-block-start: .5rem; }
.fleet-plan :is(h4, p, ul, ol) { margin: 0; }
.fleet-plan h4 { font-size: inherit; font-weight: 650; }
.fleet-plan :is(ul, ol) { padding-inline-start: 1.25em; }
.fleet-panel .fleet-report table { width: 100%; table-layout: fixed; border-collapse: collapse; }
.fleet-panel .fleet-report tr { height: 2.25rem; }
.fleet-panel .fleet-report :is(th, td) { text-align: start; padding: 4px 8px; border-block-end: 1px solid var(--fleet-line); }
.fleet-panel .fleet-report th { color: var(--fleet-muted); font-size: var(--fleet-label-size); font-weight: 600; }
.fleet-panel .fleet-report tbody tr:last-child td { border-block-end: 0; }
.fleet-panel .fleet-report :is(th, td):last-child { width: 5.5rem; text-align: center; }
.fleet-panel .fleet-artifacts { display: grid; gap: var(--fleet-gap); list-style: none; margin: 0; padding: 0; }
.fleet-panel .fleet-artifacts li { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: .5rem; overflow-wrap: anywhere; }
.fleet-panel .fleet-artifacts a { color: var(--fleet-accent-text); text-decoration: underline; }
.fleet-panel .fleet-artifacts button { font-size: .75rem; }
.fleet-panel .fleet-diff { grid-column: 1 / -1; }
.fleet-panel .fleet-diff summary { color: var(--fleet-accent-text); }
.fleet-panel .fleet-report pre { margin: 0; }
.fleet-panel :is(.fleet-events, .fleet-raw-report, .fleet-diff) summary {
  display: flex;
  align-items: center;
  gap: var(--fleet-gap);
  min-block-size: var(--fleet-target-min);
  border-radius: var(--fleet-radius-control);
  cursor: pointer;
  list-style: none;
}
.fleet-panel summary::-webkit-details-marker { display: none; }
.fleet-panel summary svg { width: 16px; height: 16px; transition: transform var(--fleet-hover); }
.fleet-panel details[open] > summary svg { transform: rotate(90deg); }
.fleet-panel .fleet-raw-report summary { color: var(--fleet-muted); font-size: .75rem; padding-block: .25rem; }
.fleet-panel .fleet-events summary { padding-block-start: 8px; font-weight: 600; }
.fleet-panel .fleet-events ul { display: grid; gap: .25rem; margin: .5rem 0 0; padding-inline-start: 1.5rem; }
.fleet-panel .fleet-events p { margin: .5rem 0 0 1.5rem; }
.fleet-panel .fleet-events time { color: var(--fleet-muted); }
.fleet-panel .fleet-answer-notice:not(:has(p)) { display: none; }
.fleet-panel .fleet-answer-notice p { display: flex; align-items: center; gap: var(--fleet-gap); color: var(--fleet-positive); }

.fleet-panel .fleet-tabpanel:not([hidden]) {
  display: flex;
  flex-direction: column;
  gap: .75rem;
}
.fleet-panel .fleet-tabpanel:not(.fleet-settings-page) { flex: 1; min-block-size: 0; }
.fleet-panel .fleet-settings-page { padding-block-end: 1.25rem; }
.fleet-panel .fleet-settings-section {
  display: grid;
  gap: var(--fleet-gap);
  padding: 20px;
  border: 1px solid var(--fleet-line);
  border-radius: var(--fleet-radius-card);
  background: var(--fleet-surface);
}
.fleet-panel .fleet-team-row, .fleet-panel .fleet-team-row > button {
  min-width: 0; max-width: 100%; white-space: normal; overflow-wrap: anywhere;
}
.fleet-panel .fleet-team-detail { display: grid; gap: .4rem; margin-block-start: .5rem; font-size: var(--fleet-label-size); }
.fleet-panel .fleet-settings-section h2 { font-size: .875rem; font-weight: 600; letter-spacing: normal; }
.fleet-panel .fleet-settings-page .fleet-muted { font-size: var(--fleet-label-size); }
.fleet-panel .fleet-settings-section input {
  min-block-size: var(--fleet-setting-height);
}
.fleet-panel .fleet-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .5rem; }
.fleet-panel .fleet-field { display: grid; align-content: start; gap: 4px; min-width: 0; font-size: var(--fleet-label-size); }
.fleet-panel .fleet-form-actions { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; margin-block-start: .5rem; }
.fleet-panel .fleet-settings-section .fleet-form-actions {
  border-block-start: 1px solid var(--fleet-line);
  padding-block-start: 8px;
}
.fleet-panel .fleet-saved { position: relative; }
.fleet-panel .fleet-saved-visual {
  display: inline-flex;
  align-items: center;
  gap: .25rem;
  color: var(--fleet-positive);
  opacity: 0;
  transition: opacity 200ms ease-out;
}
.fleet-panel .fleet-saved[data-saved="true"] .fleet-saved-visual { opacity: 1; }

.fleet-panel[data-narrow] .fleet-shell { height: auto; min-height: 100%; padding: .75rem; }
.fleet-panel[data-narrow] .fleet-chrome { position: sticky; top: .5rem; }
.fleet-panel[data-narrow] .fleet-grid { display: flex; flex-direction: column; }
.fleet-panel[data-narrow] .fleet-list [role="listbox"] { max-block-size: min(42dvh, var(--fleet-visible-height, 100dvh) * .42); }
.fleet-panel[data-narrow] .fleet-detail { overflow: visible; }
.fleet-panel[data-narrow] .fleet-detail-header { position: relative; }
@container fleet-panel (width < 31rem) {
  .fleet-panel .fleet-chrome { padding: .5rem .75rem; gap: .5rem; }
  .fleet-panel .fleet-header-main { align-items: flex-start; }
  .fleet-panel .fleet-sea { block-size: 44px; margin-inline: -2px; border-radius: 8px; }
  .fleet-panel .fleet-sea-fish-a { top: 2px; font-size: 11px; }
  .fleet-panel .fleet-sea-fish-b { top: 14px; font-size: 10px; }
  .fleet-panel .fleet-sea-wave-a { top: 24px; font-size: 11px; }
  .fleet-panel .fleet-sea-wave-b { top: 34px; font-size: 10px; }
  .fleet-panel .fleet-tabs { justify-self: stretch; }
  .fleet-panel .fleet-tabs button { gap: 4px; min-inline-size: 0; padding: 0 4px; line-height: 1.1; white-space: normal; }
  .fleet-panel .fleet-fields { grid-template-columns: minmax(0, 1fr); }
  .fleet-panel button { max-inline-size: 100%; white-space: normal; }
  .fleet-panel .fleet-artifacts li { grid-template-columns: minmax(0, 1fr); }
  .fleet-panel .fleet-search { flex: 1 1 100%; }
  .fleet-panel .fleet-search input { inline-size: 100%; }
  .fleet-panel .fleet-load { margin: 0; }
  .fleet-panel .fleet-header-actions { gap: 4px; }
}
.fleet-panel[data-mobile-detail] :is(.fleet-chrome, .fleet-filters, .fleet-list, .fleet-selection-hint) {
  display: none;
}
.fleet-panel[data-mobile-detail] .fleet-shell { gap: 8px; padding: 12px; }
.fleet-panel[data-narrow] .fleet-detail-back { margin-block-end: 8px; color: var(--fleet-accent-text); }
.fleet-panel[data-narrow] [role="listbox"]:focus-visible .fleet-ticket[data-cursor] { border-color: var(--fleet-accent); }
.fleet-panel[data-narrow] .fleet-detail-content > .fleet-detail-context:not(:first-of-type) { order: 1; }
.fleet-panel[data-narrow] .fleet-detail-content > :is(.fleet-report, .fleet-events) { order: 2; }
@media (prefers-reduced-motion: reduce) {
  .fleet-panel :is(button, .fleet-ticket, .fleet-search, .fleet-select, summary svg),
  .fleet-panel .fleet-tabs::before, .fleet-panel .fleet-saved-visual { transition: none; }
  .fleet-panel .fleet-sea-track, .fleet-panel .fleet-sea-copy { animation: none; }
  .fleet-panel :is(button:not(:disabled), .fleet-ticket):is(:hover, :active) { transform: none; }
}
@media (prefers-reduced-transparency: reduce), (prefers-contrast: more) {
  .fleet-panel .fleet-chrome { background: var(--fleet-surface); backdrop-filter: none; }
  .fleet-panel :is(.fleet-group-heading, .fleet-detail-header)::after { display: none; }
}
@media (prefers-contrast: more) {
  .fleet-panel { --fleet-line: var(--fleet-muted); }
  .fleet-panel button { --fleet-button-line: var(--fleet-muted); }
  .fleet-panel .fleet-health-notice { outline: 1px solid var(--fleet-warning); outline-offset: -1px; }
}

.fleet-panel .fleet-usage-notes { font-size: var(--fleet-label-size); min-inline-size: 0; }
.fleet-panel .fleet-usage-notes summary { cursor: pointer; }
.fleet-panel .fleet-usage-notes p { margin-block: .35rem 0; }
.fleet-panel .fleet-usage-notes summary:focus-visible { outline: 2px solid var(--fleet-accent); outline-offset: 2px; }
.fleet-panel .fleet-empty .fleet-usage-notes { max-inline-size: 30rem; }
button.fleet-session-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font: inherit;
  white-space: nowrap;
  cursor: pointer;
}
.fleet-session-badge span { font-variant-numeric: tabular-nums; }
.fleet-session-badge:hover { background: var(--dsw-alias-interactive-bg-hover); }
.fleet-session-badge:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; }
@media (forced-colors: active) {
  .fleet-panel .fleet-contrast-label { display: inline; font-size: var(--fleet-label-size); }
  .fleet-panel :is(.fleet-ticket, [role="tab"])[aria-selected="true"] {
    outline: 2px solid Highlight;
    outline-offset: -3px;
  }
  .fleet-panel .fleet-pause[data-paused] { inline-size: auto; padding-inline: .5rem; border: 2px solid ButtonText; }
  .fleet-panel .fleet-health-dot { outline: 1px solid CanvasText; }
  .fleet-panel .fleet-health-dot[data-tone="warning"], .fleet-panel .fleet-health-notice {
    outline: 2px solid Highlight;
    border-radius: 0;
  }
  .fleet-panel .fleet-health-issue::before { border: 1px solid CanvasText; }
  .fleet-panel :is(button, input, select, textarea):disabled {
    opacity: 1;
    color: GrayText;
    border: 1px dashed GrayText;
  }
  .fleet-panel .fleet-agent-logo img {
    background: #fff;
    forced-color-adjust: none;
  }
}
.fleet-quota {
  /* Sidebar footer is outside .fleet-panel, so it must carry its own tokens:
     the popover renders in the top layer but still inherits these values. */
  --fleet-quota-blue: light-dark(#2563eb, #60a5fa);
  --fleet-quota-blue-text: light-dark(#1d4ed8, #93c5fd);
  --fleet-text: light-dark(#1f2328, #f2f3f5);
  --fleet-muted: light-dark(#5f6672, #a5acb7);
  --fleet-line: light-dark(rgb(0 0 0 / 10%), rgb(255 255 255 / 12%));
  --fleet-surface: light-dark(#ffffff, #1e1e20);
  --fleet-fill: light-dark(#eceef2, #2c2c2f);
  --fleet-shadow: light-dark(rgb(20 24 32 / 16%), rgb(0 0 0 / 46%));
  --fleet-radius-control: 10px;
  --fleet-radius-pill: 999px;
  --fleet-target-min: 28px;
  --fleet-accent: light-dark(#405ce8, #a2b0ff);
  --fleet-positive: light-dark(#18794e, #85dfb1);
  --fleet-warning: light-dark(#8f5203, #f3c277);
  --fleet-danger: light-dark(#b22c42, #ff9cac);
  --fleet-slide: cubic-bezier(.2, .8, .2, 1);
  container-type: inline-size;
  inline-size: 100%;
  min-inline-size: 0;
  margin: 4px 0;
  color: var(--fleet-muted);
  font: inherit;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.fleet-quota[data-wide="false"] { inline-size: 32px; }
.fleet-quota[data-wide="false"] .fleet-quota-trigger { padding-inline: 0; border-inline: 0; background-clip: border-box; }
.fleet-quota button {
  color: inherit;
  font: inherit;
  cursor: pointer;
  border-radius: var(--fleet-radius-control);
}
.fleet-quota-trigger {
  box-sizing: border-box;
  display: block;
  inline-size: 100%;
  min-inline-size: 0;
  min-block-size: var(--fleet-target-min);
  padding: 6px 9px;
  text-align: start;
  border: 0 solid transparent;
  border-inline: 3px solid transparent;
  background: transparent;
  background-clip: padding-box;
}
.fleet-quota button:is(:hover, :focus-visible) { background: var(--fleet-fill); }
.fleet-quota button:focus-visible { outline: 2px solid var(--fleet-accent); outline-offset: -2px; }
.fleet-quota-full {
  display: grid;
  gap: 4px;
  inline-size: 100%;
  padding-block: 2px;
}
.fleet-quota-item {
  display: grid;
  grid-template-columns: 16px minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
  min-inline-size: 0;
  text-align: start;
}
.fleet-quota-logo { inline-size: 16px; block-size: 16px; object-fit: contain; }
.fleet-quota-name {
  min-inline-size: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--fleet-text);
  font-size: 12px;
}
.fleet-quota-value {
  color: var(--fleet-quota-blue-text);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.fleet-quota-item, .fleet-quota-compact {
  min-inline-size: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fleet-quota-compact, .fleet-quota-rail { display: none; }
@container (width < 230px) {
  .fleet-quota-full { display: none; }
  .fleet-quota-compact { display: block; white-space: normal; overflow-wrap: anywhere; }
}
.fleet-quota[data-wide="false"] :is(.fleet-quota-full, .fleet-quota-compact) { display: none; }
.fleet-quota[data-wide="false"] .fleet-quota-rail {
  display: grid;
  font-size: 11px;
  line-height: 1.15;
  text-align: center;
  overflow-wrap: anywhere;
  white-space: normal;
  padding: 2px 0;
}
.fleet-quota-rail > span { white-space: nowrap; }
.fleet-quota .fleet-quota-value[data-tone="accent"] { color: var(--fleet-quota-blue-text); }
.fleet-quota-item[data-tone="warning"] .fleet-quota-value { color: var(--fleet-warning); }
.fleet-quota-item[data-tone="danger"] .fleet-quota-value { color: var(--fleet-danger); }
.fleet-quota [data-tone="warning"] { color: var(--fleet-warning); }
.fleet-quota [data-tone="danger"] { color: var(--fleet-danger); }
.fleet-quota-popover {
  --quota-width: min(320px, 100% - 16px);
  --quota-offset: clamp(8px, var(--quota-bottom, 8px), 100dvh - 7rem);
  box-sizing: border-box;
  position: fixed;
  inset: auto;
  left: clamp(8px, var(--quota-left, 8px), 100% - var(--quota-width) - 8px);
  bottom: var(--quota-offset);
  inline-size: var(--quota-width);
  max-block-size: calc(100dvh - var(--quota-offset) - 8px);
  overflow: auto;
  margin: 0;
  padding: 12px 14px;
  border: 1px solid var(--fleet-line);
  border-radius: var(--fleet-radius-control);
  background: var(--fleet-surface);
  box-shadow: 0 4px 18px var(--fleet-shadow);
  color: var(--fleet-text);
  font: inherit;
  line-height: 1.5;
}
.fleet-quota-popover h2, .fleet-quota-popover h3, .fleet-quota-popover :is(p, dl, dd) { margin: 0; }
.fleet-quota-popover h2 { font-size: 14px; }
.fleet-quota-popover h3 { font-size: 12px; }
.fleet-quota-popover section, .fleet-quota-popover footer {
  margin-block-start: 8px;
  padding-block-start: 8px;
  border-block-start: 1px solid var(--fleet-line);
}
.fleet-quota-popover dl > div, .fleet-quota-popover footer {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px;
}
.fleet-quota-popover dd { text-align: end; }
.fleet-quota-status { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 2px 8px; }
.fleet-quota-status p { min-inline-size: 0; }
.fleet-quota-status small { margin-inline-start: auto; white-space: nowrap; }
.fleet-quota-status + dl { margin-block-start: 4px; }
.fleet-quota-popover .fleet-quota-window {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 2px 8px;
  align-items: baseline;
}
.fleet-quota-window .fleet-quota-bar {
  grid-column: 1 / -1;
  block-size: 3px;
  margin-block: 4px 8px;
  border-radius: var(--fleet-radius-pill);
  background: color-mix(in srgb, var(--fleet-fill) 70%, transparent);
  overflow: hidden;
}
.fleet-quota-window .fleet-quota-bar > span {
  display: block;
  block-size: 100%;
  border-radius: inherit;
  background: var(--fleet-quota-blue);
  opacity: .95;
  transition: inline-size 220ms var(--fleet-slide);
}
.fleet-quota-window .fleet-quota-reset { grid-column: 1 / -1; text-align: end; margin-block-start: -4px; }
.fleet-quota-window[data-tone="warning"] .fleet-quota-bar > span { background: var(--fleet-warning); }
.fleet-quota-window[data-tone="danger"] .fleet-quota-bar > span { background: var(--fleet-danger); }
@media (prefers-reduced-motion: reduce) {
  .fleet-quota-window .fleet-quota-bar > span { transition: none; }
}
.fleet-quota-popover small { display: block; font-size: 11px; }
.fleet-quota-popover :is(dt, p, small, footer) { color: var(--fleet-muted); }
.fleet-quota-popover footer button {
  padding: 3px 9px;
  border: 1px solid var(--fleet-line);
  background: transparent;
  color: var(--fleet-text);
}
.fleet-quota-popover footer button:disabled { cursor: wait; color: var(--fleet-muted); }



/* Right-sidebar dispatch view: the default right pane is narrow, so this layout
   is single-column/wrapping first and uses container queries rather than the
   full Fleet panel breakpoints. */
.fleet-sidebar-shell { display: flex; flex: 1 1 auto; flex-direction: column; container-type: inline-size; min-inline-size: 0; min-block-size: 0; block-size: 100%; max-inline-size: 100%; }
.fleet-sidebar-dispatch {
  --fleet-sidebar-text: light-dark(#1f2328, #f2f3f5);
  --fleet-sidebar-muted: light-dark(#585f6b, #b0b6bf);
  --fleet-sidebar-line: light-dark(rgb(0 0 0 / 8%), rgb(255 255 255 / 10%));
  --fleet-sidebar-fill: light-dark(#f0f0f2, #29292c);
  --fleet-sidebar-card: light-dark(#fff, #1c1c1e);
  --fleet-sidebar-accent: light-dark(#3953d4, #9caeff);
  --fleet-sidebar-warning: light-dark(#8f5203, #f3c277);
  --fleet-sidebar-danger: light-dark(#b22c42, #ff9cac);
  --fleet-sidebar-positive: light-dark(#16764b, #85dfb1);
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-inline-size: 0;
  min-block-size: 0;
  block-size: 100%;
  padding: 12px;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, var(--fleet-sidebar-muted) 55%, transparent) transparent;
  color: var(--fleet-sidebar-text);
  font: inherit;
  font-size: .8125rem;
  line-height: 1.4;
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}
.fleet-sidebar-dispatch > * { flex: 0 0 auto; }
.fleet-sidebar-dispatch, .fleet-sidebar-dispatch * { box-sizing: border-box; }
.fleet-sidebar-dispatch::-webkit-scrollbar { inline-size: 8px; block-size: 8px; }
.fleet-sidebar-dispatch::-webkit-scrollbar-thumb { border: 2px solid transparent; border-radius: 999px; background: color-mix(in srgb, var(--fleet-sidebar-muted) 55%, transparent); background-clip: padding-box; }
.fleet-sidebar-dispatch :is(h2, p, ul) { margin: 0; }
.fleet-sidebar-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; min-inline-size: 0; }
.fleet-sidebar-head > div { min-inline-size: 0; }
.fleet-sidebar-head h2 { font-size: .9375rem; font-weight: 650; line-height: 1.25; }
.fleet-sidebar-status { margin-block-start: 2px; color: var(--fleet-sidebar-muted); font-size: .75rem; }
.fleet-sidebar-open, .fleet-sidebar-retry { flex: none; min-block-size: 28px; padding: 3px 8px; border: 1px solid var(--fleet-sidebar-line); border-radius: 8px; background: var(--fleet-sidebar-fill); color: inherit; font: inherit; cursor: pointer; }
.fleet-sidebar-open:hover, .fleet-sidebar-retry:hover { background: var(--fleet-sidebar-card); }
.fleet-sidebar-open:focus-visible, .fleet-sidebar-retry:focus-visible, .fleet-sidebar-ticket:focus-visible { outline: 2px solid var(--fleet-sidebar-accent); outline-offset: 2px; }
.fleet-sidebar-tickets { display: grid; gap: 8px; padding: 0; list-style: none; }
.fleet-sidebar-tickets li { min-inline-size: 0; }
.fleet-sidebar-ticket { display: grid; grid-template-columns: 36px minmax(0, 1fr); column-gap: 12px; align-items: center; inline-size: 100%; min-inline-size: 0; padding: 10px 12px; text-align: start; border: 1px solid var(--fleet-sidebar-line); border-radius: 8px; background: var(--fleet-sidebar-card); color: inherit; font: inherit; cursor: pointer; }
.fleet-sidebar-ticket-logo { inline-size: 36px; block-size: 36px; object-fit: contain; }
.fleet-sidebar-ticket-copy { display: grid; gap: 8px; min-inline-size: 0; }
.fleet-sidebar-ticket:hover { background: var(--fleet-sidebar-fill); }
.fleet-sidebar-ticket-title { font-weight: 600; line-height: 1.4; overflow-wrap: anywhere; }
.fleet-sidebar-ticket-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-inline-size: 0; color: var(--fleet-sidebar-muted); font-size: .75rem; }
.fleet-sidebar-ticket-state, .fleet-sidebar-ticket-model { display: inline-flex; align-items: center; min-inline-size: 0; max-inline-size: 100%; padding: 3px 10px; overflow: hidden; border: 1px solid transparent; border-radius: 9999px; corner-shape: round; font-size: .6875rem; font-weight: 600; line-height: 1.35; text-overflow: ellipsis; white-space: nowrap; }
.fleet-sidebar-ticket-state { --fleet-sidebar-state: var(--fleet-sidebar-muted); border-color: color-mix(in srgb, var(--fleet-sidebar-state) 24%, transparent); background: color-mix(in srgb, var(--fleet-sidebar-state) 12%, transparent); color: var(--fleet-sidebar-state); }
.fleet-sidebar-ticket-state[data-tone="positive"] { --fleet-sidebar-state: var(--fleet-sidebar-positive); }
.fleet-sidebar-ticket-state[data-tone="warning"] { --fleet-sidebar-state: var(--fleet-sidebar-warning); }
.fleet-sidebar-ticket-state[data-tone="danger"] { --fleet-sidebar-state: var(--fleet-sidebar-danger); }
.fleet-sidebar-ticket-state[data-tone="accent"] { --fleet-sidebar-state: var(--fleet-sidebar-accent); }
.fleet-sidebar-ticket-model { border-color: var(--fleet-sidebar-line); background: var(--fleet-sidebar-fill); color: var(--fleet-sidebar-muted); }
.fleet-sidebar-empty { color: var(--fleet-sidebar-muted); }
@container (width < 24rem) {
  .fleet-sidebar-dispatch { gap: 8px; padding: 8px; }
  .fleet-sidebar-head { flex-direction: column; align-items: stretch; }
  .fleet-sidebar-open { inline-size: 100%; text-align: center; }
  .fleet-sidebar-ticket { column-gap: 10px; padding: 8px 10px; }
}
@container (width < 15rem) {
  .fleet-sidebar-head h2 { font-size: .875rem; }
  .fleet-sidebar-ticket-meta { font-size: .6875rem; }
}


.fleet-tab-title-icon { flex: none; }

/* Global and per-session model default editors. */
.fleet-model-defaults { display: grid; gap: 8px; min-inline-size: 0; }
.fleet-model-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; min-inline-size: 0; }
.fleet-model-group { min-inline-size: 0; margin: 0; padding: 8px 10px 10px; border: 1px solid var(--fleet-line, var(--fleet-sidebar-line, rgb(128 128 128 / 25%))); border-radius: 10px; }
.fleet-model-group legend { display: flex; align-items: center; gap: 6px; padding-inline: 4px; font-size: .8125rem; font-weight: 600; }
.fleet-model-group-logo { inline-size: 16px; block-size: 16px; object-fit: contain; }
.fleet-model-group .fleet-field { display: grid; align-content: start; gap: 4px; min-width: 0; font-size: .75rem; }
.fleet-model-group :is(input, select) { box-sizing: border-box; inline-size: 100%; min-inline-size: 0; }
.fleet-model-group .fleet-model-note { font-size: .72rem; line-height: 1.35; }
.fleet-model-defaults .fleet-form-actions { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
.fleet-model-actions { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
.fleet-model-defaults-details > summary { cursor: pointer; font-weight: 600; }
.fleet-model-defaults-details > summary:focus-visible { outline: 2px solid var(--fleet-accent); outline-offset: 2px; }
.fleet-panel .fleet-model-defaults { margin-block-start: .5rem; }
@container fleet-panel (width < 46rem) { .fleet-panel .fleet-model-grid { grid-template-columns: minmax(0, 1fr); } }
.fleet-sidebar-model-defaults { padding: 10px 12px 12px; border: 1px solid var(--fleet-sidebar-line); border-radius: 12px; background: var(--fleet-sidebar-card); font-size: .75rem; }
.fleet-sidebar-model-defaults > summary { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-block-size: 30px; margin: 0 0 2px; padding: 4px 6px; border-radius: 8px; font-size: .8125rem; font-weight: 650; cursor: pointer; list-style: none; transition: background-color 140ms ease; }
.fleet-sidebar-model-defaults > summary::-webkit-details-marker { display: none; }
.fleet-sidebar-model-defaults > summary:hover { background: var(--fleet-sidebar-fill); }
.fleet-sidebar-model-defaults > summary::after { content: ''; flex: none; inline-size: 6px; block-size: 6px; border-inline-end: 1.5px solid var(--fleet-sidebar-muted); border-block-end: 1.5px solid var(--fleet-sidebar-muted); transform: rotate(45deg); transition: transform 140ms ease; }
.fleet-sidebar-model-defaults[open] > summary::after { transform: rotate(-135deg); }
.fleet-sidebar-model-help { margin: 2px 6px 10px; color: var(--fleet-sidebar-muted); font-size: .72rem; line-height: 1.45; }
.fleet-sidebar-model-defaults .fleet-model-grid { grid-template-columns: minmax(0, 1fr); gap: 10px; }
.fleet-sidebar-model-defaults .fleet-model-defaults { gap: 10px; }
.fleet-sidebar-model-defaults .fleet-model-group { padding: 10px 12px 12px; border-color: var(--fleet-sidebar-line); border-radius: 10px; background: var(--fleet-sidebar-card); }
.fleet-sidebar-model-defaults .fleet-model-group legend { gap: 7px; padding-inline: 6px; font-size: .8125rem; font-weight: 650; line-height: 1.2; }
.fleet-sidebar-model-defaults .fleet-model-group-logo { inline-size: 17px; block-size: 17px; }
.fleet-sidebar-model-defaults .fleet-form-actions { display: grid; gap: 10px; padding-block-start: 2px; }
.fleet-sidebar-model-defaults .fleet-model-actions { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); gap: 8px; align-items: stretch; }
.fleet-sidebar-model-defaults .fleet-model-actions button { inline-size: 100%; min-block-size: 36px; padding: 0 12px; overflow: hidden; border-radius: 9px; font: inherit; font-size: .75rem; font-weight: 650; line-height: 1.25; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; transition: background-color 140ms ease, border-color 140ms ease, transform 100ms ease; }
.fleet-sidebar-model-defaults .fleet-model-actions button:active:not(:disabled) { transform: scale(.985); }
.fleet-sidebar-model-defaults .fleet-model-actions button:disabled { opacity: .5; cursor: default; }
.fleet-sidebar-model-defaults .fleet-model-actions .fleet-primary { border: 1px solid transparent; background: var(--fleet-sidebar-accent); color: light-dark(#fff, #151936); box-shadow: 0 1px 2px color-mix(in srgb, var(--fleet-sidebar-accent) 24%, transparent); }
.fleet-sidebar-model-defaults .fleet-model-actions .fleet-primary:hover:not(:disabled) { background: color-mix(in srgb, var(--fleet-sidebar-accent) 88%, black); }
.fleet-sidebar-model-defaults .fleet-model-actions .fleet-secondary { border: 1px solid var(--fleet-sidebar-line); background: var(--fleet-sidebar-card); color: var(--fleet-sidebar-text); font-weight: 550; }
.fleet-sidebar-model-defaults .fleet-model-actions .fleet-secondary:hover:not(:disabled) { border-color: color-mix(in srgb, var(--fleet-sidebar-muted) 35%, var(--fleet-sidebar-line)); background: var(--fleet-sidebar-fill); }
.fleet-sidebar-model-defaults .fleet-field { display: grid; gap: 6px; min-inline-size: 0; color: var(--fleet-sidebar-muted); font-size: .75rem; }
.fleet-sidebar-model-defaults .fleet-muted { color: var(--fleet-sidebar-muted); }
.fleet-sidebar-model-defaults .fleet-model-note { margin: 0; padding: 7px 9px; border-radius: 8px; background: color-mix(in srgb, var(--fleet-sidebar-fill) 62%, transparent); font-size: .72rem; line-height: 1.45; }
.fleet-sidebar-model-defaults .fleet-model-recommended { display: flex; align-items: center; gap: 8px; min-block-size: 28px; padding: 4px 8px; margin: 2px 0 8px; border-radius: 8px; background: color-mix(in srgb, var(--fleet-sidebar-fill) 72%, transparent); color: var(--fleet-sidebar-text); font-size: .75rem; font-weight: 500; cursor: pointer; transition: background-color 140ms ease; }
.fleet-sidebar-model-defaults .fleet-model-recommended:hover { background: var(--fleet-sidebar-fill); }
.fleet-sidebar-model-defaults .fleet-model-recommended input[type="checkbox"] { inline-size: 15px; block-size: 15px; flex: none; margin: 0; accent-color: var(--fleet-sidebar-accent); }
.fleet-sidebar-model-defaults :is(input, select) { box-sizing: border-box; inline-size: 100%; min-inline-size: 0; min-block-size: 34px; padding: 0 10px; border: 1px solid var(--fleet-sidebar-line); border-radius: 8px; background: var(--fleet-sidebar-card); color: var(--fleet-sidebar-text); font: inherit; font-size: .75rem; transition: border-color 140ms ease, box-shadow 140ms ease; }
.fleet-sidebar-model-defaults input::placeholder { color: var(--fleet-sidebar-muted); opacity: .85; }
.fleet-sidebar-model-defaults :is(input, select, button, summary):focus-visible { outline: 2px solid var(--fleet-sidebar-accent); outline-offset: 2px; }
.fleet-sidebar-model-defaults .fleet-model-picker > input { padding-inline-end: 32px; }
.fleet-sidebar-model-defaults .fleet-model-picker-toggle { inline-size: 32px; border-radius: 0 8px 8px 0; }
.fleet-sidebar-model-defaults .fleet-saved { display: flex; justify-content: flex-end; min-block-size: 16px; }
.fleet-sidebar-model-defaults .fleet-saved-visual { display: inline-flex; align-items: center; gap: 4px; color: var(--fleet-sidebar-positive); font-size: .75rem; opacity: 0; transition: opacity 200ms ease-out; }
.fleet-sidebar-model-defaults .fleet-saved[data-saved="true"] .fleet-saved-visual { opacity: 1; }
.fleet-sidebar-model-defaults .fleet-saved-visual svg { inline-size: 14px; block-size: 14px; }
.fleet-sidebar-model-defaults .fleet-error { margin: 0; padding: 6px 8px; border-radius: 8px; background: color-mix(in srgb, var(--fleet-sidebar-danger) 10%, transparent); color: var(--fleet-sidebar-danger); }
@container (width < 17rem) { .fleet-sidebar-model-defaults .fleet-model-actions { grid-template-columns: minmax(0, 1fr); } }


/* Searchable model picker: a portal-positioned listbox with model names. */
.fleet-model-picker { position: relative; display: flex; min-inline-size: 0; }
.fleet-model-picker > input { flex: 1 1 auto; inline-size: 100%; min-inline-size: 0; padding-inline-end: 28px; }
.fleet-sidebar-model-defaults .fleet-model-picker > input { padding-inline-end: 28px; }
.fleet-model-picker-toggle { position: absolute; inset-block: 0; inset-inline-end: 0; display: grid; place-items: center; inline-size: 28px; padding: 0; border: 0; border-radius: 0 6px 6px 0; background: transparent; color: var(--fleet-sidebar-muted, var(--fleet-muted, #6b7280)); cursor: pointer; }
.fleet-panel .fleet-model-picker-toggle { border: 0; background: transparent; }
.fleet-model-picker-toggle:hover { background: var(--fleet-sidebar-fill, var(--fleet-fill, rgb(128 128 128 / 12%))); }
.fleet-model-picker-toggle svg { inline-size: 16px; block-size: 16px; transform: rotate(90deg); transition: transform 120ms ease-out; }
.fleet-model-picker-toggle[aria-expanded="true"] svg { transform: rotate(-90deg); }
.fleet-model-menu { box-sizing: border-box; display: flex; flex-direction: column; padding: 4px; border: 1px solid light-dark(rgb(0 0 0 / 12%), rgb(255 255 255 / 16%)); border-radius: 10px; background: light-dark(#fff, #1c1c1e); color: light-dark(#1f2328, #f2f3f5); box-shadow: 0 8px 24px light-dark(rgb(31 35 40 / 18%), rgb(0 0 0 / 50%)); font-size: 12px; line-height: 1.35; }
.fleet-model-menu-head { padding: 4px 8px 5px; color: light-dark(#585f6b, #b0b6bf); font-size: 11px; }
.fleet-model-menu-scroll { min-block-size: 0; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: light-dark(rgb(88 95 107 / 55%), rgb(176 182 191 / 55%)) transparent; }
.fleet-model-option { display: grid; grid-template-columns: minmax(0, 1fr) auto 18px; align-items: center; gap: 10px; inline-size: 100%; min-inline-size: 0; padding: 7px 8px; border: 0; border-radius: 6px; background: transparent; color: inherit; text-align: start; font: inherit; cursor: pointer; }
.fleet-model-option:hover, .fleet-model-option[data-active="true"] { background: light-dark(#f0f0f2, #29292c); }
.fleet-model-option[aria-selected="true"] { color: light-dark(#1d4ed8, #93c5fd); }
.fleet-model-option-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.fleet-model-option-id { color: light-dark(#585f6b, #b0b6bf); font-size: 11px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.fleet-model-option svg { inline-size: 16px; block-size: 16px; }
.fleet-model-menu-empty { margin: 0; padding: 8px; color: light-dark(#585f6b, #b0b6bf); }


.fleet-model-recommended { display: flex; align-items: center; gap: 6px; font-size: .75rem; cursor: pointer; }
.fleet-model-recommended input[type="checkbox"] { inline-size: 14px; block-size: 14px; margin: 0; flex: none; accent-color: var(--fleet-accent, var(--fleet-sidebar-accent)); }

`
