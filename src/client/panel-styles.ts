export const panelStyles = `
.fleet-panel, .fleet-quota, [data-conversation-tabs][data-fleet-tab-indicator] {
  --fleet-accent: light-dark(#4d6bfe, #8195ff);
  --fleet-press: 160ms ease-out;
  --fleet-hover: 160ms ease-out;
  --fleet-slide: 200ms ease-out;
  --fleet-radius-pill: 999px;
}
.fleet-panel, .fleet-quota {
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
}
.fleet-panel {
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
.fleet-panel :is(input, select, textarea)[aria-invalid="true"] { border-color: var(--fleet-danger); }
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
.fleet-panel .fleet-visually-hidden, .fleet-cluster .fleet-visually-hidden { position: absolute; inline-size: 1px; block-size: 1px; clip-path: inset(50%); overflow: hidden; }
.fleet-panel [data-tone="positive"] { --fleet-tone: var(--fleet-positive); }
.fleet-panel [data-tone="warning"] { --fleet-tone: var(--fleet-warning); }
.fleet-panel [data-tone="danger"] { --fleet-tone: var(--fleet-danger); }
.fleet-panel [data-tone="neutral"] { --fleet-tone: var(--fleet-muted); }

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
.fleet-panel :is(.fleet-header, .fleet-header-actions, .fleet-load) {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
}
.fleet-panel .fleet-header { justify-content: space-between; gap: .5rem 1rem; }
.fleet-panel .fleet-header-actions { gap: .5rem; }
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
  grid-template-columns: 46px minmax(0, 1fr);
  grid-template-rows: auto auto;
  align-content: center;
  align-items: center;
  gap: 4px 12px;
  min-block-size: 84px;
  padding: 14px 16px;
  border: 1px solid var(--fleet-line);
  border-radius: var(--fleet-radius-card);
  background: var(--fleet-surface);
  cursor: pointer;
  touch-action: manipulation;
  transition: transform var(--fleet-press), background-color var(--fleet-hover), border-color var(--fleet-hover);
}
.fleet-panel .fleet-ticket + .fleet-ticket { margin-block-start: 10px; }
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
[data-conversation-tabs][data-fleet-tab-indicator] > [role="tab"]:active {
  background-color: color-mix(in srgb, var(--fleet-accent) 9%, transparent);
}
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
.fleet-panel .fleet-ticket-top strong { font-size: .875rem; font-weight: 600; }
.fleet-panel .fleet-ticket-summary { grid-column: 2; font-size: .8125rem; }
.fleet-panel .fleet-ticket-meta { flex-wrap: wrap; min-block-size: 1.125rem; color: var(--fleet-muted); font-size: .75rem; }
.fleet-panel .fleet-state:has(.fleet-fallback) { max-inline-size: 100%; white-space: normal; }
.fleet-panel .fleet-fallback { margin-inline-start: 4px; color: var(--fleet-muted); }
.fleet-panel .fleet-ticket-meta > span + span:not(.fleet-state)::before {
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
  padding: 2px 8px;
  border-radius: var(--fleet-radius-pill);
  max-inline-size: 100%;
  white-space: normal;
  font-size: .75rem;
  font-weight: 600;
}
.fleet-panel .fleet-pill { background: color-mix(in srgb, var(--fleet-tone) 12%, var(--fleet-surface)); color: var(--fleet-tone); }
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
  gap: .75rem;
  padding: 1rem 1rem .75rem;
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
  gap: .75rem;
  flex: 1 1 16rem;
  min-width: 0;
}
.fleet-panel .fleet-detail-title { min-width: 0; }
.fleet-panel .fleet-detail-header h2 { margin-block-end: 4px; font-size: 1.125rem; font-weight: 600; overflow-wrap: anywhere; }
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
.fleet-cluster-detail .fleet-plan ul { padding-inline-start: 1.25em; list-style: disc; }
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
.fleet-panel .fleet-report pre { margin: 0; }
.fleet-panel :is(.fleet-events, .fleet-raw-report, .fleet-session-models) summary {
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
.fleet-panel .fleet-settings-section h2 { font-size: .875rem; font-weight: 600; letter-spacing: normal; }
.fleet-panel .fleet-settings-page .fleet-muted { font-size: var(--fleet-label-size); }
.fleet-panel :is(.fleet-settings-section, .fleet-session-models) :is(input:not([type="checkbox"]), select) {
  min-block-size: var(--fleet-setting-height);
}
.fleet-panel .fleet-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .5rem; }
.fleet-panel fieldset.fleet-fields { margin: 0 0 .5rem; padding: .5rem; border: 1px solid var(--fleet-line); border-radius: var(--fleet-radius-control); min-width: 0; }
.fleet-panel fieldset legend { padding-inline: 4px; font-weight: 600; }
.fleet-panel .fleet-combo { position: relative; display: flex; flex-wrap: wrap; align-items: start; }
.fleet-panel .fleet-combo input { inline-size: 100%; padding-inline-end: var(--fleet-control-height); }
.fleet-panel .fleet-combo-toggle {
  --fleet-button-fill: transparent;
  --fleet-button-line: transparent;
  position: absolute;
  inset-inline-end: 2px;
  inset-block-start: 2px;
  inline-size: var(--fleet-target-min);
  min-block-size: var(--fleet-target-min);
  padding: 0;
  color: var(--fleet-muted);
}
.fleet-panel .fleet-combo-list {
  flex: 0 0 100%; min-inline-size: 0;
  display: grid; padding: 4px; margin-block-start: 4px;
  max-block-size: min(14rem, 30dvh, var(--fleet-menu-viewport-height, 100dvh) / 4);
  overflow: auto; overscroll-behavior: contain; scroll-padding-block: 4px;
  background: var(--fleet-surface); border: 1px solid var(--fleet-line);
  border-radius: var(--fleet-radius-control); box-shadow: 0 4px 12px var(--fleet-shadow);
}
.fleet-panel .fleet-combo-option {
  --fleet-button-line: transparent;
  display: block;
  min-inline-size: 0;
  padding: 4px 8px;
  overflow: hidden;
  font-weight: 400;
  text-align: start;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fleet-panel .fleet-combo-option.is-active { --fleet-button-fill: var(--fleet-selected); }
.fleet-panel .fleet-combo-option[aria-selected="true"] { color: var(--fleet-accent-text); font-weight: 600; }
.fleet-panel .fleet-combo-empty { margin: 0; padding: 4px 8px; color: var(--fleet-muted); font-size: var(--fleet-label-size); }
.fleet-panel .fleet-field { display: grid; align-content: start; gap: 4px; min-width: 0; font-size: var(--fleet-label-size); }
.fleet-panel .fleet-field [role="alert"] { color: var(--fleet-danger); }
.fleet-panel fieldset.fleet-model-group { margin-block-end: 0; }
.fleet-panel .fleet-model-group .fleet-form-actions { margin-block-start: 0; }
.fleet-panel .fleet-toggle { display: flex; align-items: center; gap: var(--fleet-gap); grid-column: 1 / -1; width: fit-content; min-block-size: var(--fleet-target-min); }
.fleet-panel .fleet-prompt-team { margin-block-end: .5rem; }
.fleet-panel .fleet-prompt-section > :not(legend) { grid-column: 1 / -1; }
.fleet-panel .fleet-prompt-actions { display: flex; flex-wrap: wrap; gap: var(--fleet-gap); }
.fleet-panel .fleet-prompt-update { display: grid; justify-items: start; gap: var(--fleet-gap); }
.fleet-panel .fleet-prompt-update summary { cursor: pointer; }
.fleet-panel .fleet-prompt-default { white-space: pre-wrap; overflow-wrap: anywhere; }
.fleet-panel .fleet-form-actions { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; margin-block-start: .5rem; }
.fleet-panel :is(.fleet-settings-section, .fleet-session-models) .fleet-form-actions {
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

.fleet-panel.fleet-session {
  block-size: calc(100% - 16px);
  /* The session view can grow with its content while DSH keeps the composer docked. */
  max-block-size: min(var(--fleet-visible-height, 100dvh), max(0px, calc(var(--dsh-conversation-viewport-height, 100%) - var(--dsh-composer-height, 0px) - 16px)));
}
.fleet-session .fleet-shell { padding: 16px; }
.fleet-session .fleet-header { display: flex; align-items: center; }
.fleet-session .fleet-header h2 { font-size: 1.0625rem; font-weight: 600; }
.fleet-session .fleet-icon-button { inline-size: var(--fleet-control-height); min-block-size: var(--fleet-control-height); }
.fleet-session .fleet-open-panel { color: var(--fleet-accent-text); }
.fleet-session .fleet-empty { min-block-size: 0; padding: 40px 16px; }
.fleet-panel .fleet-session-models {
  flex: none;
  border: 1px solid var(--fleet-line);
  border-radius: var(--fleet-radius-card);
  background: var(--fleet-surface);
}
.fleet-panel .fleet-session-models summary { padding: 8px 12px; font-size: .875rem; font-weight: 600; }
.fleet-panel .fleet-session-models summary svg { color: var(--fleet-muted); }
.fleet-panel .fleet-session-models > :not(summary) { margin: 0 12px 12px; }
.fleet-panel .fleet-session-models .fleet-muted { font-size: var(--fleet-caption-size); }
.fleet-panel .fleet-model-groups {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--fleet-gap);
}
.fleet-panel .fleet-model-groups > form { display: grid; min-inline-size: 0; }
.fleet-panel .fleet-session-models .fleet-model-groups {
  margin-block: .5rem;
}
.fleet-panel .fleet-model-group { grid-template-columns: minmax(0, 1fr); align-content: start; }
.fleet-panel .fleet-catalog-status {
  margin-inline-start: .45rem;
  color: var(--fleet-muted);
  font-size: var(--fleet-caption-size);
  font-weight: normal;
}
.fleet-panel .fleet-catalog-status[data-stale] { color: var(--fleet-warning); }
.fleet-panel .fleet-model-source { min-block-size: 3em; overflow-wrap: anywhere; }
@container fleet-panel (width >= 47rem) {
  .fleet-panel .fleet-model-groups .fleet-model-group { align-content: stretch; }
  .fleet-panel .fleet-model-groups .fleet-form-actions { align-self: end; }
}

[data-conversation-tabs][data-fleet-tab-indicator] { position: relative; }
[data-conversation-tabs][data-fleet-tab-indicator] > [aria-selected="true"]::after { background: transparent; }
[data-conversation-tabs][data-fleet-tab-indicator]::after {
  position: absolute;
  top: 0;
  left: 0;
  inline-size: 1.5rem;
  block-size: 2px;
  border-radius: var(--fleet-radius-pill);
  background: var(--fleet-accent);
  transform: translate(calc(var(--fleet-tab-x, 0px) - 50%), var(--fleet-tab-y, 0px));
  opacity: 0;
  transition: transform var(--fleet-slide), opacity var(--fleet-press);
  content: '';
  pointer-events: none;
}
[data-conversation-tabs][data-fleet-tab-active]::after { opacity: 1; }

.fleet-panel[data-narrow] .fleet-shell { height: auto; min-height: 100%; padding: .75rem; }
.fleet-panel[data-narrow] .fleet-chrome { position: sticky; top: .5rem; }
.fleet-panel[data-narrow] .fleet-grid { display: flex; flex-direction: column; }
.fleet-panel[data-narrow] .fleet-model-groups { grid-template-columns: minmax(0, 1fr); }
.fleet-panel[data-narrow] .fleet-model-source { min-block-size: 0; }
.fleet-panel[data-narrow] .fleet-list [role="listbox"] { max-block-size: min(42dvh, var(--fleet-visible-height, 100dvh) * .42); }
.fleet-panel[data-narrow] .fleet-detail { overflow: visible; }
.fleet-panel[data-narrow] .fleet-detail-header { position: relative; }
@container fleet-panel (width < 31rem) {
  .fleet-panel .fleet-chrome { padding: .5rem .75rem; gap: .5rem; }
  .fleet-panel .fleet-header { align-items: flex-start; }
  .fleet-panel .fleet-tabs { justify-self: stretch; }
  .fleet-panel .fleet-tabs button { gap: 4px; min-inline-size: 0; padding: 0 4px; line-height: 1.1; white-space: normal; }
  .fleet-panel .fleet-fields { grid-template-columns: minmax(0, 1fr); }
  .fleet-panel button:not(.fleet-combo-option) { max-inline-size: 100%; white-space: normal; }
  .fleet-panel .fleet-artifacts li { grid-template-columns: minmax(0, 1fr); }
  .fleet-panel .fleet-search { flex: 1 1 100%; }
  .fleet-panel .fleet-search input { inline-size: 100%; }
  .fleet-panel .fleet-load { margin: 0; }
  .fleet-panel .fleet-header-actions { gap: 4px; }
  .fleet-session .fleet-open-panel { inline-size: 2rem; padding: 0; }
  .fleet-session .fleet-open-panel span { display: none; }
}
.fleet-panel[data-mobile-detail] :is(.fleet-chrome, .fleet-filters, .fleet-list, .fleet-selection-hint, .fleet-session-models) {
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
  .fleet-panel :is(button:not(:disabled), .fleet-ticket):is(:hover, :active) { transform: none; }
  [data-conversation-tabs][data-fleet-tab-indicator]::after { transition: none; }
}
@media (prefers-reduced-transparency: reduce), (prefers-contrast: more) {
  .fleet-panel .fleet-chrome { background: var(--fleet-surface); backdrop-filter: none; }
  .fleet-panel :is(.fleet-group-heading, .fleet-detail-header)::after { display: none; }
}
@media (prefers-contrast: more) {
  .fleet-panel { --fleet-line: var(--fleet-muted); }
  .fleet-panel button { --fleet-button-line: var(--fleet-muted); }
  .fleet-panel .fleet-health-notice { outline: 1px solid var(--fleet-warning); outline-offset: -1px; }
  [data-conversation-tabs][data-fleet-tab-indicator]::after { block-size: 3px; }
}

.fleet-quota {
  --fleet-quota-blue: light-dark(#2563eb, #60a5fa);
  --fleet-quota-blue-text: light-dark(#1d4ed8, #93c5fd);
}
.fleet-quota {
  container-type: inline-size;
  inline-size: 100%;
  min-inline-size: 0;
  margin: 2px 0;
  color: var(--fleet-muted);
  font: inherit;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.fleet-quota[data-wide="false"] { inline-size: 32px; }
.fleet-quota[data-wide="false"] .fleet-quota-trigger { padding-inline: 0; }
.fleet-quota button {
  color: inherit;
  font: inherit;
  cursor: pointer;
  border-radius: var(--fleet-radius-control);
}
.fleet-quota-trigger {
  display: block;
  inline-size: 100%;
  min-inline-size: 0;
  min-block-size: var(--fleet-target-min);
  padding: 6px 8px;
  text-align: start;
  border: 0;
  background: transparent;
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
.fleet-quota-status { display: grid; gap: 2px; }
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

.fleet-cluster, .fleet-cluster-detail, .fleet-cluster-toggle {
  --fleet-cluster-text: var(--dsw-alias-label-primary);
  --fleet-cluster-muted: light-dark(#585f6b, #b0b6bf);
  --fleet-cluster-surface: var(--dsw-alias-bg-layer-1);
  --fleet-cluster-line: var(--dsw-alias-border-l3);
  --fleet-cluster-fill: var(--dsw-alias-interactive-bg-hover);
  --fleet-cluster-accent: light-dark(#3953d4, #9caeff);
  color: var(--fleet-cluster-text);
  font-size: 12px;
  line-height: 1.4;
}
.fleet-cluster {
  --fleet-cluster-max-height: min(48dvh, 480px);
  --fleet-cluster-row-height: 50px;
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  grid-column: 1 / -1;
  min-inline-size: 0;
  inline-size: 100%;
  max-block-size: min(var(--fleet-cluster-max-height), var(--fleet-visible-height, 100dvh) * .48);
  margin-block: 6px 8px;
  overflow: clip;
  border: 1px solid var(--fleet-cluster-line);
  border-radius: 12px;
  background: var(--fleet-cluster-surface);
  font-variant-numeric: tabular-nums;
  -webkit-app-region: no-drag;
}
.fleet-cluster:not([hidden]) { animation: fleet-cluster-enter 180ms ease-out; }
.fleet-cluster[hidden], .fleet-cluster [hidden] { display: none; }
.fleet-cluster *, .fleet-cluster *::before, .fleet-cluster, .fleet-cluster-detail, .fleet-cluster-detail * {
  box-sizing: border-box;
}
.fleet-cluster :is(ul, p), .fleet-cluster-detail :is(ul, p, h2, h3, dl, dd) { margin: 0; }
.fleet-cluster ul, .fleet-cluster-detail ul { padding: 0; list-style: none; }
.fleet-cluster button, .fleet-cluster-detail button, button.fleet-cluster-toggle {
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  font: inherit;
  cursor: pointer;
  touch-action: manipulation;
  transition: background-color 160ms ease-out;
}
.fleet-cluster button, .fleet-cluster-detail button { color: inherit; }
.fleet-cluster button:focus-visible, .fleet-cluster-detail :is(button, .fleet-cluster-detail-content):focus-visible,
.fleet-cluster-toggle:focus-visible {
  outline: 2px solid var(--fleet-cluster-accent);
  outline-offset: -2px;
}
@media (hover: hover) {
  .fleet-cluster button:hover, .fleet-cluster-detail button:hover, button.fleet-cluster-toggle:hover {
    background: var(--fleet-cluster-fill);
  }
}
.fleet-cluster button:active, .fleet-cluster-detail button:active, button.fleet-cluster-toggle:active {
  background: var(--fleet-cluster-fill);
  box-shadow: inset 0 0 0 1px var(--fleet-cluster-line);
  transition: none;
}
button.fleet-cluster-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-block-size: 28px;
  padding-inline: 6px;
  color: var(--fleet-cluster-text);
  font-size: 12px;
  white-space: nowrap;
}
button.fleet-cluster-toggle[aria-expanded="true"] { background: var(--fleet-cluster-fill); }
.fleet-cluster-toggle > img { object-fit: contain; }
.fleet-cluster-count {
  min-inline-size: 20px;
  padding: 1px 5px;
  border-radius: 999px;
  background: var(--fleet-cluster-fill);
  color: var(--fleet-cluster-muted);
  font-size: 11px;
  text-align: center;
}
.fleet-cluster-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 4px 12px;
  padding: 6px 12px;
  border-block-end: 1px solid var(--fleet-cluster-line);
}
.fleet-cluster-main, .fleet-cluster-stats { display: flex; align-items: baseline; gap: 6px; min-inline-size: 0; }
.fleet-cluster-main strong { flex: none; font-weight: 600; }
.fleet-cluster-main > span, .fleet-cluster-task > * {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.fleet-cluster-main > span, .fleet-cluster-stats, .fleet-cluster-task > span,
.fleet-cluster-row-title, .fleet-cluster-elapsed { color: var(--fleet-cluster-muted); }
.fleet-cluster-stats { flex-wrap: wrap; align-items: center; gap: 4px 8px; font-size: 11px; margin-inline-start: auto; }
.fleet-cluster-stats > span { white-space: nowrap; }
.fleet-cluster button.fleet-cluster-close {
  display: grid;
  place-items: center;
  inline-size: 28px;
  block-size: 28px;
  flex: none;
  padding: 0;
  color: var(--fleet-cluster-muted);
  font-size: 18px;
  line-height: 1;
}
.fleet-cluster-external {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding-inline: 6px;
  border-radius: 999px;
  color: var(--dsw-alias-state-warn-label);
  background: color-mix(in srgb, currentColor 12%, transparent);
}
.fleet-cluster-external-dot {
  inline-size: 5px;
  block-size: 5px;
  border-radius: 50%;
  background: currentColor;
}
.fleet-cluster-avatar {
  position: relative;
  display: grid;
  flex: none;
  place-items: center;
  inline-size: 28px;
  block-size: 28px;
  border: 1px solid var(--fleet-cluster-line);
  border-radius: 50%;
  corner-shape: round;
  background: color-mix(in srgb, var(--fleet-cluster-text) 4%, var(--fleet-cluster-surface));
  box-shadow: 0 1px 2px color-mix(in srgb, #000 6%, transparent);
}
.fleet-cluster-avatar-logo {
  inline-size: 70%;
  block-size: 70%;
  object-fit: contain;
}
.fleet-cluster-avatar[data-running] {
  border-color: color-mix(in srgb, var(--fleet-cluster-accent) 55%, var(--fleet-cluster-line));
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--fleet-cluster-accent) 12%, transparent);
}
:is(.fleet-agent-logo img, .fleet-quota-logo, .fleet-cluster-avatar-logo, .fleet-cluster-toggle > img) {
  background: light-dark(transparent, #fff);
  border-radius: 20%;
}
.fleet-cluster-body {
  display: grid;
  grid-template-columns: 340px minmax(0, 1fr);
  min-block-size: 0;
}
.fleet-cluster-master {
  display: flex;
  flex-direction: column;
  min-inline-size: 0;
  min-block-size: 0;
  border-inline-end: 1px solid var(--fleet-cluster-line);
}
.fleet-cluster-rows {
  min-block-size: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}
.fleet-cluster-rows ul { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; padding: 6px; }
.fleet-cluster-scope, .fleet-cluster-external-summary {
  flex: none;
  padding: 8px 14px;
  color: var(--fleet-cluster-muted);
  font-size: 12px;
  line-height: 16px;
}
button.fleet-cluster-row {
  display: grid;
  grid-template-columns: auto minmax(0, .9fr) minmax(0, 1.6fr) minmax(0, max-content) 24px;
  align-items: center;
  gap: 6px;
  inline-size: 100%;
  min-block-size: var(--fleet-cluster-row-height);
  padding: 6px 10px;
  text-align: start;
}
button.fleet-cluster-row[aria-current] {
  background: color-mix(in srgb, var(--fleet-cluster-accent) 6%, var(--fleet-cluster-surface));
  border-color: var(--fleet-cluster-accent);
}
.fleet-cluster-task { display: grid; min-inline-size: 0; }
.fleet-cluster-task > :is(strong, span) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fleet-cluster-task > strong { font-size: 12px; line-height: 14px; font-weight: 600; }
.fleet-cluster-row-title {
  min-inline-size: 0;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  overflow-wrap: anywhere;
  font-size: 12px;
  line-height: 13px;
}
.fleet-cluster-task > span, .fleet-cluster-elapsed { font-size: 11px; line-height: 12px; }
.fleet-cluster-elapsed { text-align: end; }
.fleet-cluster-state { display: flex; align-items: center; gap: 4px; font-size: 11px; line-height: 13px; }
.fleet-cluster-status {
  flex: none;
  inline-size: 6px;
  block-size: 6px;
  border: 1px solid currentColor;
  border-radius: 50%;
  corner-shape: round;
  color: var(--fleet-cluster-muted);
}
.fleet-cluster-status:is([data-status="running"], [data-status="attention"], [data-status="waiting"], [data-status="blocked"],
  [data-status="failed"], [data-status="ready"], [data-status="done"]) { background: currentColor; }
.fleet-cluster-status[data-status="running"] { color: var(--fleet-cluster-accent); }
.fleet-cluster-status[data-status="attention"] { color: var(--dsw-alias-state-warn-label); }
.fleet-cluster-status:is([data-status="blocked"], [data-status="failed"]) { color: var(--dsw-alias-state-error-primary); }
.fleet-cluster-status:is([data-status="ready"], [data-status="done"]) { color: var(--dsw-alias-state-success-primary); }
.fleet-cluster-detail {
  display: flex;
  flex-direction: column;
  block-size: 100%;
  min-inline-size: 0;
  min-block-size: 0;
  font-size: 13px;
}
.fleet-cluster-empty {
  display: grid;
  place-items: center;
  flex: 1;
  padding: 16px;
  color: var(--fleet-cluster-muted);
  text-align: center;
}
.fleet-cluster-detail-content {
  flex: 1;
  overflow: auto;
  padding: 16px;
  overflow-wrap: anywhere;
}
.fleet-cluster-ticket-id { color: var(--fleet-cluster-muted); font-size: 11px; }
.fleet-cluster-detail-content h2 { margin-block: 5px 12px; font-size: 16px; line-height: 1.35; }
.fleet-cluster-detail-content h3 { margin-block-end: 4px; font-size: 12px; font-weight: 650; }
.fleet-cluster-detail-content section { margin-block-start: 14px; }
.fleet-cluster-summary, .fleet-cluster-events, .fleet-cluster-detail dt { color: var(--fleet-cluster-muted); }
.fleet-cluster-detail dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 5px 12px; }
.fleet-cluster-tests li { display: flex; justify-content: space-between; gap: 6px; }
.fleet-cluster-tests [data-passed] { color: var(--dsw-alias-state-error-primary); }
.fleet-cluster-tests [data-passed="true"] { color: var(--dsw-alias-state-success-primary); }
.fleet-cluster-events li + li { margin-block-start: 5px; }
.fleet-cluster-events time, .fleet-cluster-tests [data-passed] { font-variant-numeric: tabular-nums; }
.fleet-cluster-events strong { color: var(--fleet-cluster-text); font-weight: 600; }
.fleet-cluster-detail footer {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 8px;
  padding: 8px 16px;
  border-block-start: 1px solid var(--fleet-cluster-line);
}
.fleet-cluster-detail :is(footer, .fleet-cluster-error) button {
  min-block-size: 29px;
  padding: 2px 8px;
  border-radius: 6px;
  color: var(--fleet-cluster-accent);
}
.fleet-cluster-error { color: var(--dsw-alias-state-error-primary); }
.fleet-cluster-skeleton { display: grid; gap: 8px; padding-block: 12px; }
.fleet-cluster-skeleton span { block-size: 10px; border-radius: 4px; background: var(--fleet-cluster-fill); }
.fleet-cluster-skeleton span:nth-child(2) { inline-size: 90%; }
.fleet-cluster-skeleton span:nth-child(3) { inline-size: 45%; }
.fleet-cluster-heading {
  display: grid;
  gap: 2px;
  min-inline-size: 0;
}
.fleet-cluster-heading > strong { font-size: 13px; line-height: 16px; }
.fleet-cluster-model {
  display: flex;
  align-items: baseline;
  gap: 5px;
  min-inline-size: 0;
  overflow: hidden;
  color: var(--fleet-cluster-muted);
  font-size: 11px;
  line-height: 14px;
  white-space: nowrap;
}
.fleet-cluster-model > span { overflow: hidden; text-overflow: ellipsis; }
.fleet-cluster-model > span + span::before { content: '·'; margin-inline-end: 5px; }
button.fleet-cluster-row {
  grid-template-columns: auto minmax(0, 1fr) max-content;
  gap: 10px;
  min-block-size: 56px;
  padding: 8px 12px;
}
button.fleet-cluster-row[aria-current] { box-shadow: inset 2px 0 0 var(--fleet-cluster-accent); }
.fleet-cluster-row-main {
  display: grid;
  gap: 3px;
  min-inline-size: 0;
}
.fleet-cluster-row-main .fleet-cluster-row-title { font-size: 12.5px; line-height: 1.35; font-weight: 550; }
.fleet-cluster-row-meta {
  display: flex;
  align-items: baseline;
  gap: 5px;
  min-inline-size: 0;
  overflow: hidden;
  color: var(--fleet-cluster-muted);
  font-size: 11px;
  line-height: 14px;
  white-space: nowrap;
}
.fleet-cluster-row-meta > span { overflow: hidden; text-overflow: ellipsis; }
.fleet-cluster-row-meta > span:first-child { flex: none; }
.fleet-cluster-row-meta > span + span::before { content: '·'; margin-inline-end: 5px; }
.fleet-cluster-row-tail {
  display: grid;
  justify-items: end;
  gap: 5px;
}
.fleet-cluster-row-tail .fleet-cluster-state {
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--fleet-cluster-fill);
  white-space: nowrap;
}
.fleet-cluster-row-tail .fleet-cluster-elapsed { font-size: 11px; line-height: 12px; }
.fleet-cluster-detail-content { padding: 20px 24px 24px; }
.fleet-cluster-detail-hero {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding-block-end: 16px;
  border-block-end: 1px solid var(--fleet-cluster-line);
}
.fleet-cluster-avatar-lg { inline-size: 40px; block-size: 40px; }
.fleet-cluster-detail-title { flex: 1; min-inline-size: 0; }
.fleet-cluster-detail-title code { color: var(--fleet-cluster-muted); font-size: 11px; }
.fleet-cluster-detail-title h2 { margin: 2px 0 4px; font-size: 17px; line-height: 1.3; }
.fleet-cluster-detail-title p { margin: 0; color: var(--fleet-cluster-muted); font-size: 11.5px; line-height: 1.45; }
.fleet-cluster-detail-status {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: 999px;
  background: var(--fleet-cluster-fill);
  font-size: 11px;
  white-space: nowrap;
}
.fleet-cluster-detail-status[data-status="running"] { color: var(--fleet-cluster-accent); }
.fleet-cluster-facts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 140px), 1fr));
  gap: 8px;
  margin-block: 14px 4px;
}
.fleet-cluster-facts > div {
  min-inline-size: 0;
  padding: 8px 10px;
  border: 1px solid var(--fleet-cluster-line);
  border-radius: 9px;
  background: color-mix(in srgb, var(--fleet-cluster-text) 2%, var(--fleet-cluster-surface));
}
.fleet-cluster-facts span {
  display: block;
  margin-block-end: 2px;
  color: var(--fleet-cluster-muted);
  font-size: 11px;
  line-height: 13px;
}
.fleet-cluster-facts strong { display: block; font-size: 12px; font-weight: 550; line-height: 1.4; overflow-wrap: anywhere; }
.fleet-cluster-detail .fleet-cluster-card {
  margin-block-start: 12px;
  padding: 12px 14px;
  border: 1px solid var(--fleet-cluster-line);
  border-radius: 10px;
  background: color-mix(in srgb, var(--fleet-cluster-text) 1.5%, var(--fleet-cluster-surface));
}
.fleet-cluster-card h3 { margin: 0 0 6px; font-size: 12px; }
.fleet-cluster-card .fleet-cluster-summary { color: var(--fleet-cluster-text); }
.fleet-cluster-tests li + li { margin-block-start: 4px; }
.fleet-cluster-tests [data-passed] { min-inline-size: 26px; text-align: end; }
.fleet-cluster-detail footer { padding: 10px 24px; }
.fleet-cluster-detail footer button { max-inline-size: 100%; white-space: normal; overflow-wrap: anywhere; }
.fleet-cluster-detail footer button:first-child {
  color: var(--fleet-cluster-accent);
  font-weight: 600;
}
.fleet-cluster[data-narrow] .fleet-cluster-heading { display: none; }
.fleet-cluster[data-narrow] button.fleet-cluster-row { min-block-size: 52px; padding: 7px 10px; }
.fleet-cluster[data-narrow] .fleet-cluster-row-meta { white-space: normal; }
.fleet-cluster[data-narrow] :is(.fleet-cluster-state, .fleet-cluster-detail-status) {
  max-inline-size: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
}
.fleet-cluster[data-narrow] .fleet-cluster-detail-hero { gap: 10px; }
.fleet-cluster[data-narrow] .fleet-cluster-avatar-lg { inline-size: 34px; block-size: 34px; }
.fleet-cluster[data-narrow] .fleet-cluster-facts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.fleet-cluster[data-narrow] .fleet-cluster-detail footer { padding: 8px 14px; }
@keyframes fleet-cluster-enter {
  from { opacity: 0; max-block-size: 0; margin-block: 0; }
}
.fleet-cluster .fleet-cluster-detail-content {
  min-block-size: 0;
  overscroll-behavior: contain;
}
.fleet-cluster button.fleet-cluster-back {
  min-block-size: 32px;
  padding-inline: 8px;
  color: var(--fleet-cluster-accent);
}
/* The transcript scrolls in the content child. Keep the outer frame from
   retaining a horizontal focus scroll when the right sidebar resizes it. */
[data-phase="active"]:has(.fleet-cluster-toggle):has([data-conversation-content]) { overflow: clip; }
.fleet-cluster[data-narrow] { --fleet-cluster-max-height: min(42dvh, 360px); }
.fleet-cluster[data-narrow] .fleet-cluster-body { grid-template-columns: minmax(0, 1fr); }
.fleet-cluster[data-narrow] .fleet-cluster-master { border-inline-end: 0; }
.fleet-cluster[data-narrow] button.fleet-cluster-row { grid-template-columns: auto minmax(0, 1fr) minmax(0, max-content); }
.fleet-cluster[data-narrow] .fleet-cluster-task { display: none; }
.fleet-cluster[data-narrow] .fleet-cluster-elapsed { display: none; }
.fleet-cluster[data-narrow] .fleet-cluster-detail-content { padding: 10px 12px; }
@media (prefers-reduced-motion: reduce) {
  .fleet-cluster:not([hidden]), .fleet-cluster button, .fleet-cluster-detail button, button.fleet-cluster-toggle {
    animation: none;
    transition: none;
  }
}
@media (prefers-contrast: more) {
  .fleet-cluster { --fleet-cluster-line: var(--fleet-cluster-muted); }
}
.fleet-panel .fleet-usage-notes { font-size: var(--fleet-label-size); min-inline-size: 0; }
.fleet-panel .fleet-usage-notes summary { cursor: pointer; }
.fleet-panel .fleet-usage-notes p { margin-block: .35rem 0; }
.fleet-panel .fleet-usage-notes summary:focus-visible { outline: 2px solid var(--fleet-accent); outline-offset: 2px; }
.fleet-panel .fleet-empty .fleet-usage-notes { max-inline-size: 30rem; }
.fleet-quota :is(.fleet-quota-rail, .fleet-quota-compact)[data-tone="warning"] {
  outline: 1px solid currentColor;
  outline-offset: -1px;
  border-radius: 4px;
}
@media (forced-colors: active) {
  .fleet-panel .fleet-contrast-label { display: inline; font-size: var(--fleet-label-size); }
  .fleet-panel :is(.fleet-ticket, .fleet-combo-option, [role="tab"])[aria-selected="true"],
  .fleet-cluster button.fleet-cluster-row[aria-current], button.fleet-cluster-toggle[aria-expanded="true"],
  [data-conversation-tabs][data-fleet-tab-indicator] > [aria-selected="true"] {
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
  .fleet-panel :is(button, input, select, textarea):disabled, .fleet-quota button:disabled {
    opacity: 1;
    color: GrayText;
    border: 1px dashed GrayText;
  }
  .fleet-panel .fleet-combo-list { border-color: CanvasText; }
  .fleet-panel .fleet-combo-option.is-active { outline: 2px solid Highlight; outline-offset: -2px; }
  .fleet-quota :is(.fleet-quota-item, .fleet-quota-status p)[data-tone="warning"] {
    outline: 1px solid CanvasText; outline-offset: -1px;
  }
  .fleet-quota-window .fleet-quota-bar { border: 1px solid CanvasText; }
  .fleet-quota-window .fleet-quota-bar > span { background: Highlight; forced-color-adjust: none; }
  :is(.fleet-agent-logo img, .fleet-quota-logo, .fleet-cluster-avatar-logo, .fleet-cluster-toggle > img) {
    background: #fff;
    forced-color-adjust: none;
  }
  .fleet-cluster-row[aria-current], .fleet-cluster-status { border-color: Highlight; }
  .fleet-cluster-status:is([data-status="queued"], [data-status="cancelled"]) { border-color: GrayText; }
}
`
