// Scoped v3 product declarations. Portal coordinates still come from the picker and DSH.
export const RETIREMENT_ROOTS = ':is(.bt-retirement,[data-hermes-retirement],[data-composer-card]:has(.bt-remote-strip))'

export const HERMES_RETIREMENT_CSS = `
html body ${RETIREMENT_ROOTS} {
  --weight-label:402; --weight-strong:469; --weight-title:536;
  --bt-ink-2:var(--retirement-muted); --bt-ink-3:var(--retirement-muted); --muted:var(--retirement-muted);
  --bt-line:var(--st-line); --bt-line-2:var(--st-line-2); --bt-accent-ink:var(--bt-main);
  --bt-tag-bg:var(--bt-hover); --bt-glass-bg:var(--st-paper);
  --bt-r-menu:var(--st-r-menu); --bt-weight-label:var(--weight-label);
  --bt-weight-strong:var(--weight-strong); --bt-weight-title:var(--weight-title);
  --st-bad-strong:var(--st-bad);
}
html body ${RETIREMENT_ROOTS} :is(button,select,input,textarea,[tabindex]):focus-visible {
  outline:3px solid var(--st-ring); outline-offset:3px;
}
.bt-remote-strip {
  box-sizing:border-box; min-height:44px; display:flex; align-items:center; gap:8px 10px; padding:6px 10px;
  border-top:1px solid var(--st-line); border-bottom:1px solid var(--st-line);
  border-radius:15px 15px 0 0; background:var(--st-raised);
}
.bt-remote-strip p { margin:0; flex:1; min-width:0; font-size:12px; line-height:17px }
.bt-remote-strip .bt-soft { flex:none }
html body ${RETIREMENT_ROOTS} .bt-soft, html body .bt-hermes-layer.bt-retirement-layer .bt-hw-button { font-family:var(--bt-head-font); font-weight:var(--weight-strong) }
html body ${RETIREMENT_ROOTS} .bt-soft {
  display:inline-flex; align-items:center; justify-content:center; gap:6px;
  border:1px solid var(--st-line-2); border-radius:10px; background:var(--st-paper);
  color:var(--bt-ink); white-space:normal; text-align:center;
}
html body ${RETIREMENT_ROOTS} .bt-soft:hover, html body .bt-hermes-layer.bt-retirement-layer .bt-hw-secondary:hover { background:var(--bt-hover) }
html body ${RETIREMENT_ROOTS} .bt-soft[data-primary] {
  background:var(--bt-ink); color:var(--bt-main); border-color:var(--bt-ink);
  min-height:30px; box-shadow:var(--st-clay);
}
html body ${RETIREMENT_ROOTS} .bt-soft:active, html body .bt-hermes-layer.bt-retirement-layer .bt-hw-button:active { transform:translateY(1px) }
html body .bt-migration-card.bt-retirement .bt-inline {
  border:0; border-radius:4px; padding:4px 2px; background:none;
  color:var(--bt-accent); text-decoration:underline; text-underline-offset:3px;
}
html body .bt-migration-card.bt-retirement strong { font:var(--weight-strong) 14px/1.35 var(--bt-head-font) }
html body .bt-migration-card.bt-retirement { box-shadow:var(--st-lift); line-height:1.5 }
html body ${RETIREMENT_ROOTS} .bt-action-row { display:flex; align-items:center; flex-wrap:wrap; gap:8px 10px }
html body .bt-migration-card.bt-retirement .bt-inline { font-size:12px; line-height:1.5 }
html body .bt-menu.bt-model-menu[data-hermes-retirement] {
  position:fixed; z-index:78; min-width:0; padding:6px; margin-top:4px; border-radius:var(--st-r-menu);
  background:var(--st-paper); border:1px solid var(--st-line); box-shadow:var(--st-lift);
  backdrop-filter:none; -webkit-backdrop-filter:none;
}
html body .bt-menu.bt-model-menu[data-hermes-retirement] button:focus-visible, html body .bt-settings-layer[data-hermes-retirement] .bt-set-row button:focus-visible, html body .bt-hermes-layer.bt-retirement-layer .bt-hw-field input:focus-visible {
  outline:3px solid var(--st-ring); outline-offset:-3px;
}
html body .bt-menu.bt-model-menu[data-hermes-retirement] button[aria-current=true], html body .bt-menu.bt-model-menu[data-hermes-retirement] button[data-highlighted] { background:var(--bt-hover) }
html body .bt-menu.bt-model-menu[data-hermes-retirement] button .bt-menu-label { flex:1 }
html body .bt-menu.bt-model-menu[data-hermes-retirement] .bt-model-step > [data-route=hermes-remote] .bt-menu-label { flex:none }
html body .bt-menu.bt-model-menu[data-hermes-retirement] button .bt-menu-hint { text-align:end }
html body .bt-menu.bt-model-menu[data-hermes-retirement] .bt-model-step > [data-route=hermes-remote] .bt-menu-hint { flex:1 }
html body .bt-menu.bt-model-menu[data-hermes-retirement] button > svg { margin:0 }
html body .bt-menu.bt-model-menu[data-hermes-retirement] .bt-model-tick { margin-left:auto }
html body .bt-menu.bt-model-menu[data-hermes-retirement] .bt-model-step button:disabled .bt-menu-label { color:var(--muted) }
.bt-remote-model-message { padding:6px 8px; color:var(--bt-ink); font-size:12px; line-height:17px }
.bt-remote-model-message p { margin:0 }
html body .bt-menu.bt-model-menu[data-hermes-retirement][data-docked] {
  position:fixed; z-index:78; width:min(600px,calc(100% - 16px));
  max-height:calc(100dvh - 130px); margin:0; padding:0; overflow:hidden;
}
.bt-mp-model-line { display:flex; align-items:center; min-width:0; flex:none; border-radius:6px }
.bt-mp-model-line .bt-mp-row { flex:1; min-width:0 }
html body .bt-menu.bt-model-menu[data-hermes-retirement] .bt-mp-model-line :is(.bt-mp-row,.bt-favorite) { border-radius:6px }
html body .bt-menu.bt-model-menu[data-hermes-retirement] .bt-mp-model-line .bt-favorite { flex:none; width:27px; padding:0; justify-content:center; color:var(--muted) }
html body .bt-menu.bt-model-menu[data-hermes-retirement] .bt-mp-model-line .bt-favorite[aria-pressed=true] { color:var(--bt-accent) }
.bt-mp-list .bt-mp-row, .bt-mp-list .bt-mp-action { width:100%; justify-content:flex-start }
.bt-mp-list button.bt-mp-row { padding:0 6px 0 8px }
.bt-mp-list button.bt-mp-action { gap:8px; color:var(--muted) }
.bt-mp-list button.bt-mp-action[data-move-row] { color:var(--bt-ink) }
html body .bt-menu.bt-model-menu[data-hermes-retirement] .bt-mp-list .bt-mp-action[data-manage-connection] { margin-top:0 }
.bt-mp-list button:disabled { cursor:default; color:var(--muted) }
html body .bt-menu.bt-model-menu[data-hermes-retirement] .bt-mp-tab { position:relative }
html body .bt-menu.bt-model-menu[data-hermes-retirement] .bt-mp-tab[data-setup] .bt-agent-mark { opacity:.55 }
.bt-mp-plus,.bt-mp-warn { position:absolute; inset:4px 3px auto auto; z-index:1 }
.bt-mp-plus {
  width:12px; height:12px; display:grid; place-items:center; border-radius:50%;
  background:var(--st-cyan); color:var(--st-cyan-ink); font:var(--weight-strong) 11px/1 var(--bt-head-font);
}
.bt-mp-warn { width:6px; height:6px; border-radius:50%; background:var(--st-warndot) }
.bt-mp-setup {
  display:grid; justify-items:center; align-content:center; gap:9px; flex:1; min-height:208px;
  padding:16px 10px; text-align:center;
}
.bt-mp-setup h3 { margin:0; font:var(--weight-strong) 17px/1.22 var(--bt-head-font) }
.bt-mp-setup p { margin:0 0 3px; color:var(--muted); font-size:13px; line-height:18px; text-wrap:pretty }
html body .bt-menu.bt-model-menu[data-hermes-retirement] .bt-mp-setup .bt-soft { display:inline-flex; width:auto; gap:4px; padding:5px 13px; min-height:34px; border:0; border-radius:6px; text-align:left; font-family:var(--bt-head-font); font-weight:var(--weight-strong) }
html body .bt-menu.bt-model-menu[data-hermes-retirement] .bt-mp-setup .bt-soft[data-primary] { background:var(--bt-ink); color:var(--bt-main) }
.bt-hermes-disc {
  box-sizing:border-box; display:grid; place-items:center; flex:none; width:68px; height:68px;
  border-radius:50%; background:var(--st-stage); border:1px solid var(--st-line);
}
body[data-bt-motion=lively] .bt-mp-setup .bt-hermes-disc { animation:hermes-breathe 2.4s ease-in-out infinite }
@keyframes hermes-breathe { 50% { scale:1.03 } }
html body .bt-settings-layer[data-hermes-retirement]{display:grid;place-items:center;place-content:stretch;padding:24px max(24px,env(safe-area-inset-right)) 24px max(24px,env(safe-area-inset-left))}
html body .bt-settings-layer[data-hermes-retirement] .bt-settings {
  position:relative; --bt-set-w:100%; --bt-set-h:100%; display:flex; width:min(1100px,100%); height:100%;
  box-sizing:border-box; overflow:hidden; background:var(--bt-main); border:1px solid var(--st-line);
  border-radius:var(--st-r-dialog); box-shadow:var(--st-lift);
}
html body .bt-settings-layer[data-hermes-retirement] .bt-settings-main { flex:1; width:auto; height:100% }
html body .bt-settings-layer[data-hermes-retirement] .bt-settings-head { flex:none; padding:14px 58px 4px 20px }
html body .bt-settings-layer[data-hermes-retirement] .bt-settings-head h2 { margin:0; font:var(--weight-strong) 16px/24px var(--bt-head-font) }
html body .bt-settings-layer[data-hermes-retirement] .bt-settings-scroll { padding-top:12px }
html body .bt-settings-layer[data-hermes-retirement] .bt-settings-nav { overflow:auto; scrollbar-width:thin }
html body .bt-settings-layer[data-hermes-retirement] .bt-settings-nav [aria-current=page] { background:var(--st-lilac); color:var(--st-lilac-ink); box-shadow:inset 3px 0 0 var(--st-lilac-ink) }
html body .bt-settings-layer[data-hermes-retirement] .bt-settings-item span:not(.bt-hermes-mark) { white-space:nowrap }
html body .bt-settings-layer[data-hermes-retirement] .bt-settings-item[data-remote] { flex-wrap:wrap }
html body .bt-settings-layer[data-hermes-retirement] .bt-settings-close { z-index:3 }
html body .bt-settings-layer[data-hermes-retirement] .bt-set-card { border:1px solid var(--st-line); border-radius:16px; background:var(--st-paper) }
html body .bt-settings-layer[data-hermes-retirement] .bt-set-card .bt-set-row { overflow-wrap:anywhere }
html body .bt-settings-layer[data-hermes-retirement] .bt-set-card.bt-remote-sunset, html body .bt-set-card.bt-remote-sunset {
  display:grid; gap:10px; padding:14px 16px; border-inline-start:3px solid var(--st-warn);
}
html body .bt-set-card.bt-remote-sunset > *+* { border:0 }
.bt-remote-sunset header { display:flex; align-items:center; gap:6px 10px; justify-content:space-between; flex-wrap:wrap }
.bt-remote-sunset h3 { margin:0; font:var(--weight-strong) 18px/1.25 var(--bt-head-font); letter-spacing:-.01em }
.bt-remote-sunset p { margin:0; color:var(--muted); font-size:13px; line-height:19px }
.bt-remote-card-head { display:flex; gap:10px; align-items:center; justify-content:space-between }
.bt-remote-connection .bt-set-control { gap:8px }
.bt-remote-connection .bt-set-hint { color:var(--muted) }
html body .bt-settings-layer[data-hermes-retirement] .bt-settings-nav .bt-hermes-mark { width:18px!important; height:18px!important }
html body .bt-settings-layer[data-hermes-retirement] .bt-settings-page { min-width:0 }
html body .bt-settings-layer[data-hermes-retirement] .bt-set-section[aria-label] > h3 { font-family:var(--bt-head-font) }
html body .bt-settings-layer[data-hermes-retirement] .oai-acp[data-focus] { outline:3px solid var(--st-ring); outline-offset:-3px; border-radius:10px }
html body .bt-settings-layer[data-hermes-retirement] .oai-acp-lines .bt-action-row { margin-top:4px }
html body .bt-hermes-layer.bt-retirement-layer .bt-hermes-wizard { width:min(736px,100%); max-height:100%; font-size:14px; line-height:1.5 }
html body .bt-hermes-layer.bt-retirement-layer :is(.bt-hermes-wizard,.bt-hermes-wizard *) { box-sizing:border-box }
html body .bt-hermes-layer.bt-retirement-layer .bt-hw-identity .bt-hw-close { flex:none }
html body .bt-hermes-layer.bt-retirement-layer .bt-hw-note svg { width:16px; height:16px }
html body .bt-hermes-layer.bt-retirement-layer .bt-hw-foot > div { display:flex; flex-wrap:wrap; gap:8px; justify-content:flex-end }
.bt-hw-step {
  margin:0 0 4px; color:var(--muted); font:var(--weight-label) 11px var(--bt-head-font);
  letter-spacing:.05em;
}
.bt-hw-handoff {
  height:72px; display:grid; grid-template-columns:104px minmax(48px,164px) 104px;
  justify-content:center; align-items:center; margin:0 auto 19px;
}
.bt-hw-handoff > span { display:grid; grid-template-rows:50px auto; height:72px; justify-items:center; align-items:center; align-content:center; gap:2px; min-width:0 }
.bt-hw-handoff small {
  padding:2px 8px; border:1px solid var(--st-line); border-radius:999px;
  background:var(--st-raised); font-size:11px; line-height:1.5; white-space:nowrap;
}
.bt-hw-handoff .bt-hermes-disc { width:50px; height:50px }
.bt-hw-handoff svg { width:100%; height:50px; overflow:visible }
.bt-hw-handoff path { stroke:var(--st-line-2); stroke-width:1.5; stroke-dasharray:2 5; stroke-linecap:round; fill:none }
.bt-hw-handoff circle { fill:var(--st-cyan); opacity:0; offset-path:path("M 0 36 Q 82 -5 164 36") }
body[data-bt-motion=lively] .bt-hw-handoff[data-complete] circle { animation:hermes-handoff .6s ease-out both }
@keyframes hermes-handoff { 0% { opacity:1; offset-distance:0% } 86% { opacity:1 } 100% { opacity:0; offset-distance:100% } }
.bt-hw-handoff[data-complete] .bt-hw-origin small { color:var(--muted); transition:color .6s ease-out }
.bt-hw-bot input { flex:none; width:18px; height:18px; accent-color:var(--bt-accent) }
.bt-hw-bot:focus-within { outline:3px solid var(--st-ring); outline-offset:-3px }
.bt-hw-status-line { margin:0; color:var(--st-ok); font-size:14px; line-height:1.5 }
.bt-hw-two label { min-width:0 }
html body .bt-setcard[data-page=hermes-remote][data-unavailable] {
  box-sizing:border-box; padding:12px; background:var(--st-paper); border:1px solid var(--st-line);
  border-radius:var(--st-r-menu); width:min(480px,100%); overflow:visible; font-size:14px; line-height:1.5;
}
html body .bt-setcard[data-page=hermes-remote][data-unavailable] .bt-setcard-head { display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding:0 }
html body .bt-setcard[data-page=hermes-remote][data-unavailable] .bt-setcard-kicker { color:var(--muted); font-size:12px }
html body .bt-setcard[data-page=hermes-remote][data-unavailable] .bt-setcard-title { font:var(--weight-strong) 16px var(--bt-head-font); white-space:normal; overflow:visible }
html body .bt-setcard[data-page=hermes-remote][data-unavailable] .bt-setcard-missing { margin:8px 0 10px; color:var(--muted); font-size:13px }
.bt-remote-strip, .bt-remote-model-message, .bt-migration-card.bt-retirement { overflow-wrap:anywhere }
html body .bt-hermes-layer.bt-retirement-layer{display:grid;place-items:center;padding:10px;z-index:96}
html body .bt-hermes-layer.bt-retirement-layer .bt-scrim{z-index:0}
html body .bt-retirement-layer .bt-hw-identity strong{font-weight:var(--weight-strong)}
html body .bt-retirement-layer .bt-hw-content{min-width:0}
html body .bt-retirement-layer .bt-hw-origin small{max-width:100%;overflow:hidden;text-overflow:ellipsis}
html body [data-conversation-content][data-remote-history] :is([data-chat-flow],[data-chat-group-key]) > :not(:has(.bt-remote-history-link)){display:none!important}
html body .bt-setcard[data-page=hermes-remote][data-unavailable] .bt-setcard-body{display:block;padding:0;border-top:0;max-height:none;overflow:visible}
html body .bt-retirement .bt-soft-sm{line-height:1.5}
html body [data-composer-card][data-composer-card]:has(.bt-remote-strip){
  padding:var(--bt-remote-strip-height,44px) 0 0!important; background:var(--st-raised)!important;
  border:1px solid var(--st-line)!important; border-radius:16px!important; box-shadow:var(--st-hollow)!important;
  row-gap:0!important;position:relative;
}
html body [data-composer-card][data-composer-card]:has(.bt-remote-strip):focus-within{border-color:var(--st-ring)!important}
html body [data-composer-card]:has(.bt-remote-strip) [data-composer-overlay]{inset:0 0 auto}
html body .bt-remote-strip{pointer-events:auto}
html body [class*="_root"]:has(> [data-composer-card] .bt-remote-strip){container-type:inline-size}
html body [data-composer-card][data-composer-card]:has(.bt-remote-strip)>[data-input-scroll]{
  order:0!important;flex:1 1 100%!important;padding:0 12px!important;
}
html body [data-composer-card][data-composer-card]:has(.bt-remote-strip) [data-composer-input]{
  min-height:54px!important;padding:11px 0 4px!important;
}
html body [data-composer-card]:has(.bt-remote-strip) [data-composer-placeholder]{top:11px!important}
html body [data-composer-card]:has(.bt-remote-strip) [data-composer-placeholder]::before{color:var(--muted)!important;opacity:1}
html body [data-composer-card]:has(.bt-remote-strip) [class*="_tools"]{padding:4px 0 7px 8px}
html body [data-composer-card]:has(.bt-remote-strip) [class*="_trailing"]{padding:4px 8px 7px 0}
html body .bt-model-menu[data-hermes-retirement] .bt-mp-search input{color:var(--bt-ink)}
html body .bt-model-menu[data-hermes-retirement] .bt-mp-search input::placeholder{color:var(--muted);opacity:1}
html body .bt-model-menu[data-hermes-retirement] .bt-mp-search input:focus-visible{outline:0}
html body .bt-model-menu[data-hermes-retirement] .bt-model-step button:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
html body .bt-model-menu[data-hermes-retirement] .bt-mp :is(button,[role=option]):focus-visible{outline:2px solid var(--st-ring,var(--bt-accent));outline-offset:-2px}
html body .bt-model-menu[data-hermes-retirement] .bt-favorite{display:inline-flex;align-items:center}
html body .bt-model-menu[data-hermes-retirement] .bt-favorite svg{width:14px;height:14px;margin:0}
@container (max-width:640px) {
  .bt-remote-strip { flex-wrap:wrap; padding:8px }
  .bt-remote-strip p { flex-basis:65% }
  .bt-remote-strip button { margin-inline-start:auto }
}
@media (max-width:640px) {
  html body .bt-menu.bt-model-menu[data-hermes-retirement][data-docked] { right:0; width:100%; max-height:calc(100dvh - 175px) }
  html body .bt-menu.bt-model-menu[data-hermes-retirement] .bt-mp-body { flex-direction:column; height:auto }
  html body .bt-menu.bt-model-menu[data-hermes-retirement] .bt-mp-picker { height:300px; flex:0 1 auto }
  html body .bt-menu.bt-model-menu[data-hermes-retirement] .bt-mp-effort { width:auto; height:200px; border-left:0; border-top:1px solid var(--bt-line) }
  html body .bt-menu.bt-model-menu[data-hermes-retirement] .bt-mp-kbd { display:none }
  html body .bt-settings-layer[data-hermes-retirement] { padding:0 }
  html body .bt-settings-layer[data-hermes-retirement] .bt-settings { flex-direction:column; border:0; border-radius:0 }
  html body .bt-settings-layer[data-hermes-retirement] .bt-settings-nav {
    flex:none; width:100%; flex-direction:row; align-items:center; overflow-x:auto; padding:8px;
    border:0; border-right:52px solid transparent; border-bottom:1px solid var(--st-line);
  }
  html body .bt-settings-layer[data-hermes-retirement] .bt-settings-item { flex:none; white-space:nowrap }
  html body .bt-settings-layer[data-hermes-retirement] .bt-settings-main { width:100%; flex:1; min-height:0; height:auto }
  html body .bt-settings-layer[data-hermes-retirement] .bt-settings-close { top:8px; right:8px; background:var(--st-sunk) }
  html body .bt-settings-layer[data-hermes-retirement] .bt-settings-scroll { padding-inline:14px }
  html body .bt-settings-layer[data-hermes-retirement] .bt-set-row, html body .bt-remote-connection .bt-set-row { flex-direction:column; align-items:stretch; gap:8px }
  html body .bt-remote-connection .bt-set-control { display:grid }
  html body .bt-remote-sunset .bt-action-row > button { width:100% }
  html body .bt-hermes-layer.bt-retirement-layer .bt-hw-head, html body .bt-hermes-layer.bt-retirement-layer .bt-hw-content { padding:18px }
  html body .bt-hermes-layer.bt-retirement-layer .bt-hw-foot { padding:14px 18px }
  html body .bt-hermes-layer.bt-retirement-layer .bt-hw-two { grid-template-columns:1fr }
  html body .bt-hermes-layer.bt-retirement-layer .bt-hw-bot { padding:12px 10px }
}
@media (prefers-reduced-motion:reduce) {
  ${RETIREMENT_ROOTS},${RETIREMENT_ROOTS} *,${RETIREMENT_ROOTS} *::before,${RETIREMENT_ROOTS} *::after { animation:none!important; transition:none!important; scroll-behavior:auto!important }
}
body[data-bt-motion=quiet] ${RETIREMENT_ROOTS} * { animation:none!important; transition:none!important }
`
