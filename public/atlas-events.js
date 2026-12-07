/* Semantic interaction records for the photo atlas. The session owns all storage and transport. */
(() => {
  "use strict";
  if (window.AtlasStudyInteraction) return;
  const $ = id => document.getElementById(id);
  const clock = () => performance.now();
  const elapsed = start => Math.max(0, Math.round(clock() - start));
  const sessionTime = () => window.AtlasStudy?.elapsedMs?.() ?? clock();
  const active = () => started && window.AtlasStudy?.isActive();
  const ignored = target => target?.closest?.("[data-study-ui], #studyDock, #studyGate, .study-dialog-exit");
  const querySources = new Set(["catalog_photo", "group_photo", "analysis_ring", "habitat_intersection"]);
  let started = false, covered = false, lastNav = null, visit = null, suspended = null;
  let input = "unknown", inputAt = -Infinity, navTrigger = "", navAt = -Infinity;
  let ring = null, sweep = null, photo = null, search = null, searchTimer = 0, scroll = null, scrollTimer = 0;
  let railAction = null, railTimer = 0;
  const searchFields = "#search, #analysisPanel .coSearch";
  const composing = new WeakSet(), submittedSearch = new WeakMap();
  let scrollInputAt = -Infinity, closeReason = "", failureTimer = 0;
  const failures = new Map();
  const birds = new Map();

  function record(type, fields) {
    if (active()) window.AtlasStudy.record(type, fields);
  }
  function context() {
    const state = window.AtlasExplorer?.getState() || {};
    const arrangement = $("arrangement")?.value || "catalog";
    const family = $("family")?.value, order = $("order")?.value;
    const group = state.customScope || (arrangement === "families" && (family || order)) || "";
    const group_type = group ? (state.customScope ? arrangement : family ? "families" : "orders") : "";
    return {view: state.view || "atlas", arrangement, group_type, group};
  }
  function filters() {
    const ecology = window.AtlasEcology?.getState() || {};
    return {order: $("order").value, family: $("family").value, level: $("levelFilter").value,
      hue: $("hueFilter").value, habitat: ecology.habitat || "", province: ecology.province || ""};
  }
  function matched() {
    // Includes all birds in the current scope, even for horizontally paged groups.
    const counts = ($("matchCount").textContent || "").match(/\d+/g);
    return counts ? Number(counts[0]) : 0;
  }
  function birdFields(id) {
    const bird = birds.get(Number(id));
    return bird ? {bird_id: bird.id, bird_name: bird.name} : null;
  }
  function recentInput() { return elapsed(inputAt) < 1800 ? input : "unknown"; }
  function navigationChanged() {
    if (!active()) return;
    const next = context();
    if (!lastNav || Object.keys(next).some(k => next[k] !== lastNav[k])) {
      const previous = lastNav;
      lastNav = next;
      if (previous) {
        finishSearch("navigation");
        endPhoto("navigation");
        finishRail("navigation");
        endRing("navigation");
        finishScroll();
        record("navigation", {...next, previous_view: previous.view, previous_arrangement: previous.arrangement,
          previous_group: previous.group, source: elapsed(navAt) < 1400 ? navTrigger : "atlas", input: recentInput()});
      }
    }
  }
  function flushSweep() {
    if (!sweep) return;
    record("ring_preview", sweep);
    sweep = null;
  }
  function endRing(reason, onlyInput) {
    if (onlyInput && ring && ring.input !== onlyInput && !(onlyInput === "pointer" && ring.input === "touch")) return;
    if (ring) {
      const {start, ...segment} = ring;
      const duration_ms = Math.max(0, Math.round(sessionTime() - start));
      if (duration_ms < 150 && reason === "next_segment") {
        sweep ||= {view: segment.view, arrangement: segment.arrangement, group_type: segment.group_type,
          group: segment.group, source: "analysis_ring", input: segment.input, kind: "sweep",
          first_bird_id: segment.bird_id, last_bird_id: segment.bird_id, segment_count: 0, duration_ms: 0, segments: []};
        sweep.last_bird_id = segment.bird_id;
        sweep.duration_ms += duration_ms;
        sweep.segment_count++;
        sweep.segments.push({bird_id:segment.bird_id, duration_ms, transition:segment.transition});
        if (sweep.segment_count >= 40) flushSweep();
      } else {
        flushSweep();
        record("ring_preview", {...segment, source: "analysis_ring", kind: "segment", duration_ms, reason});
      }
      ring = null;
    }
    if (reason !== "next_segment") flushSweep();
  }
  function ringPreview(id, sourceInput, transition = "change") {
    if (!active() || document.hidden || covered) return;
    if (ring?.bird_id === Number(id) && ring.input === sourceInput) return;
    endRing("next_segment");
    if (sweep && sweep.input !== sourceInput) flushSweep();
    const species = birdFields(id);
    if (species) ring = {...context(), ...species, input: sourceInput, transition, start:sessionTime()};
    input = sourceInput;
    inputAt = clock();
  }
  function photoPreview(id, trigger) {
    if (!active() || document.hidden || covered || $("detailDialog").open) return;
    if (photo?.bird_id === Number(id)) return;
    endPhoto("next_bird");
    const species = birdFields(id);
    if (!species) return;
    const ctx = context();
    const bird = birds.get(species.bird_id);
    const localGroup = {orders:bird.ord, families:bird.fam, levels:bird.level}[ctx.arrangement];
    if (visit && trigger === "focus") trigger = "detail_return";
    photo = {...ctx, ...species, source:ctx.arrangement === "catalog" ? "catalog_photo" : "group_photo",
      entry_group_type:localGroup ? ctx.arrangement : ctx.group_type, entry_group:localGroup || ctx.group,
      input:trigger === "detail_return" ? "restore" : trigger === "pointer" ? "pointer" : recentInput(), trigger,
      search_active:!!$("search").value.trim(), result_count:matched(), start_t_ms:Math.round(sessionTime())};
    record("photo_preview_start", {...photo});
  }
  function endPhoto(reason) {
    if (!photo) return;
    const end_t_ms = Math.round(sessionTime());
    record("photo_preview", {...photo, reason, end_t_ms, duration_ms:Math.max(0, end_t_ms - photo.start_t_ms)});
    photo = null;
  }
  function detailOpened(id, source, selectionOrigin = "", restored = false) {
    if (!active() || !$("detailDialog")?.open) return;
    const species = birdFields(id);
    if (!species) return;
    if (visit) detailClosed("replaced");
    finishSearch("detail_open");
    endPhoto("detail_open");
    finishRail("detail_open");
    endRing("detail_open");
    const previous = restored && suspended?.bird_id === species.bird_id ? suspended : null;
    const entry = {...context(), ...species, source: restored ? "restored" : (querySources.has(source) ? source : "group_photo"),
      input: restored ? "restore" : recentInput(), visit_id: previous?.visit_id || Array.from(crypto.getRandomValues(new Uint32Array(4)),
        n => n.toString(16).padStart(8, "0")).join(""), restored,
      image_mode: $("specimen").querySelector(".sp-views button:nth-child(2)")?.getAttribute("aria-pressed") === "true"
        ? "reconstruction" : "original"};
    if (restored) entry.original_source = previous?.original_source || previous?.source || source || "unknown";
    if (selectionOrigin) entry.selection_origin = selectionOrigin;
    const dialog = $("detailDialog");
    entry.entry_group_type = dialog.dataset.entryGroupType || entry.group_type;
    entry.entry_group = dialog.dataset.entryGroup || entry.group;
    entry.search_active = !!$("search").value.trim();
    entry.result_count = matched();
    suspended = null;
    const now = sessionTime();
    visit = {entry, start:now, visible:document.hidden || covered ? null : now, visibleMs:0, imageMode:entry.image_mode};
    closeReason = "";
    record("detail_open", entry);
  }
  function detailClosed(reason = closeReason || "dialog_close") {
    if (!visit) return;
    const {entry, start, visible, visibleMs} = visit;
    const now = sessionTime();
    record("detail_close", {...entry, reason, last_image_mode:visit.imageMode, duration_ms:Math.max(0, Math.round(now - start)),
      visible_ms:Math.max(0, Math.round(visibleMs + (visible === null ? 0 : now - visible)))});
    suspended = reason === "page_leave" ? entry : null;
    visit = null;
    closeReason = "";
  }
  function detailView(mode) {
    if (!visit) return;
    record("detail_view", {...visit.entry, previous_image_mode:visit.imageMode, image_mode:mode, input:recentInput()});
    visit.imageMode = mode;
  }
  function colour(type, index, source, selected) {
    if (!visit) return;
    const hex = birds.get(visit.entry.bird_id)?.colors[index];
    if (hex) record(type, {...visit.entry, source, entry_source: visit.entry.source, input: recentInput(),
      image_mode:visit.imageMode, color_index: index, hex, selected});
  }
  function finishSearch(reason) {
    clearTimeout(searchTimer);
    if (!search) return;
    const {target, value, fields} = search;
    search = null;
    if (composing.has(target) || submittedSearch.get(target) === value) return;
    const chars = Array.from(value);
    const data = {...fields, query:value, query_length:chars.length, query_truncated:false, reason};
    // Long pastes must respect the server's 32 KiB serialized event limit.
    if (chars.length > 4000 && new TextEncoder().encode(JSON.stringify(data)).length > 32768) {
      data.query = chars.slice(0, 4000).join("");
      data.query_truncated = true;
    }
    record("search", data);
    submittedSearch.set(target, value);
  }
  function collectSearch(target) {
    if (!active() || !target.matches(searchFields) || composing.has(target)) return;
    if (search && search.target !== target) finishSearch("switch_field");
    const family = target.matches(".coSearch");
    const term = target.value.trim();
    const value = term.toWellFormed?.() ?? term;
    if (!value && !submittedSearch.has(target) && !search) return;
    search = {target, value, fields:{...context(), source:family ? "family_directory" : "toolbar",
      result_count:family ? document.querySelectorAll(".coFamilyGarden .coFamilyCell").length : matched()}};
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => finishSearch("settled"), 900);
  }
  function visibleRailGroups(rail) {
    if (!rail?.isConnected || !rail.clientWidth) return [];
    const bounds = rail.getBoundingClientRect();
    return Array.from(rail.children).filter(section => {
      const box = section.getBoundingClientRect();
      return box.right > bounds.left + 3 && box.left < bounds.right - 3;
    }).map(section => section.dataset.groupKey);
  }
  function finishRail(reason) {
    clearTimeout(railTimer);
    if (!railAction) return;
    const {rail, lastGroups, ...fields} = railAction;
    const groups = visibleRailGroups(rail);
    record("navigation_action", {...fields, visible_groups:groups.length ? groups : lastGroups, reason});
    railAction = null;
  }
  function startRail(target, source) {
    if (!active()) return;
    const rail = document.querySelector("#ecologyAtlas .exGroupRail");
    if (!rail) return;
    if (railAction && source === "group_range" && railAction.source === source && railAction.rail === rail) {
      clearTimeout(railTimer);
      railTimer = setTimeout(() => finishRail("settled"), 220);
      return;
    }
    finishRail("next_action");
    railAction = {...context(), rail, source, input:recentInput(), start_t_ms:Math.round(sessionTime()),
      lastGroups:visibleRailGroups(rail)};
    if (source === "group_jump") railAction.target_group = target.value;
    railTimer = setTimeout(() => finishRail("settled"), 220);
  }
  function finishScroll() {
    clearTimeout(scrollTimer);
    if (!scroll) return;
    const {start, last, rail, ...fields} = scroll;
    if (rail) fields.visible_groups = visibleRailGroups(rail);
    record("scroll_summary", {...fields, duration_ms: Math.round(last - start)});
    scroll = null;
  }
  function scrolling(e) {
    if (!active() || ignored(e.target)) return;
    const node = e.target;
    if (railAction && node === railAction.rail) {
      railAction.lastGroups = visibleRailGroups(node);
      clearTimeout(railTimer);
      railTimer = setTimeout(() => finishRail("settled"), 220);
    }
    if (elapsed(scrollInputAt) > 1200) return;
    let region;
    if (node === document || node === document.scrollingElement) region = "page";
    else if (node.closest?.("#detailDialog")) region = "detail";
    else if (node.closest?.(".gridViewport, .exGroupRail, .exScopedFlock")) region = "atlas_grid";
    else return;
    if (scroll && scroll.region !== region) finishScroll();
    if (!scroll) scroll = {...context(), region, input:recentInput(), start:clock(), bird_id:visit?.entry.bird_id || null,
      rail:node.matches?.(".exGroupRail") ? node : null};
    scroll.last = clock();
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(finishScroll, 450);
  }
  function flushFailures() {
    clearTimeout(failureTimer);
    for (const fields of failures.values()) record("interaction_error", fields);
    failures.clear();
  }
  function failure(reason, id, source) {
    if (!active()) return;
    const species = birdFields(id);
    if (!species) return;
    const key = [reason,id,source].join("|");
    if (!failures.has(key)) failures.set(key, {...context(), ...species, source, reason, count: 0});
    failures.get(key).count++;
    clearTimeout(failureTimer);
    failureTimer = setTimeout(flushFailures, 600);
  }
  function finish(reason) {
    if (!started) return;
    finishSearch(reason);
    finishRail(reason);
    endPhoto(reason);
    finishScroll();
    endRing(reason);
    flushFailures();
    detailClosed(reason);
    started = false;
    lastNav = null;
  }
  function start(e) {
    if (started || !window.AtlasStudy?.isActive() || !window.AtlasExplorer?.getState || !$("grid")) return;
    if (!birds.size) for (const bird of window.ATLAS.birds) birds.set(bird.id, bird);
    started = true;
    covered = false;
    lastNav = context();
    const criteria = filters();
    const restored = e?.persisted || suspended || Object.values(criteria).some(Boolean) || $("detailDialog")?.open ||
      lastNav.arrangement !== "catalog" || lastNav.view !== "atlas" || $("search").value || $("colorSort").value !== "light";
    record("initial_state", {...lastNav, ...criteria, source: restored ? "restored" : "default", result_count: matched(),
      query_length: Array.from($("search").value.trim()).length, colour_sort: $("colorSort").value,
      family_order: document.querySelector("#familyOrderField input:checked")?.value || "", display: "photos"});
    const dialog = $("detailDialog");
    if (dialog.open && dialog.dataset.birdId) detailOpened(dialog.dataset.birdId, dialog.dataset.entrySource, dialog.dataset.selectionOrigin, true);
  }

  function setTrigger(name) { navTrigger = name; navAt = clock(); }
  function intent(e) {
    if (!active() || ignored(e.target)) return;
    input = e.type === "keydown" ? "keyboard" : e.pointerType === "touch" || e.type === "touchstart" ? "touch" : "pointer";
    inputAt = clock();
    if (e.type === "wheel" || e.type === "touchstart" || e.target.closest?.(".gridViewport, .exGroupRail, .exScopedFlock") ||
      (e.type === "keydown" && ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(e.key))) scrollInputAt = inputAt;
    if (e.type === "wheel") {setTrigger("wheel");return;}
    if (e.type === "touchstart") setTrigger("touch");
    if (e.target.closest?.("#explorerNav")) setTrigger("view_switch");
    if (e.target.closest?.("#analysisPanel")) setTrigger("analysis");
    if (e.target.closest?.("#ecologyAtlas, .orderBand, #backOverview")) setTrigger("group");
    if (e.target.closest?.("#arrangement")) setTrigger("arrangement");
    if (e.target.closest?.("#homeTitle")) setTrigger("home");
    if (e.target.closest?.("#search")) setTrigger("search");
    if (e.target.closest?.("#locate, #order, #family")) setTrigger("filter");
    if (e.type === "keydown" && e.key === "Enter" && e.target.matches?.(searchFields) &&
        !e.isComposing && e.keyCode !== 229 && !composing.has(e.target)) finishSearch("enter");
  }
  function onClick(e) {
    const target = e.target;
    if (!active() || ignored(target)) return;
    if (target.closest("#closeDetail")) closeReason = "return_button";
    if (target === $("detailDialog")) closeReason = "backdrop";
    if (target.closest("#clear, #clearEmpty, #homeTitle")) {
      collectSearch($("search"));
      finishSearch("clear_control");
    }
    if (target.closest("#clear, #clearEmpty")) {record("filter_change", {...context(), ...filters(), source:"reset", result_count:matched()});return;}
    const zoom = target.closest("#levelViews [data-zoom]");
    if (zoom) record("zoom_change", {...context(), source:"level_view", zoom:zoom.dataset.zoom});
    const button = target.closest("#locate, #ribbonPrevious, #ribbonNext, #homeTitle, #orderIndex button");
    if (button) {
      const fields = {...context(), source:button.id || "order_index", input:recentInput()};
      if (button.closest("#orderIndex")) fields.target_group = button.textContent;
      if (button.id === "locate") Object.assign(fields, birdFields(document.activeElement?.dataset?.id));
      record("navigation_action", fields);
    }
  }
  function onChange(e) {
    const target = e.target;
    if (!active() || ignored(target)) return;
    if (["order","family","levelFilter","hueFilter"].includes(target.id) || target.closest("#ecologyFilters")) {
      record("filter_change", {...context(), ...filters(), source:target.id || "ecology", result_count:matched()});
    } else if (target.id === "colorSort" || target.closest("#familyOrderField")) {
      record("sort_change", {...context(), source:target.id === "colorSort" ? "colours" : "family_order", value:target.value});
    } else if (target.matches("#ribbonJump, #ribbonRange")) {
      const fields = {...context(), source:target.id, input:recentInput()};
      if (target.id === "ribbonJump") fields.target_group = target.value;
      record("navigation_action", fields);
    } else if (target.matches(".coSelect select") && !target.closest(".coScatterLayout, .coConnectionLayout")) {
      const sort = ["name", "count"].includes(target.value);
      if (sort) record("sort_change", {...context(), source:"category_order", value:target.value});
      else record("filter_change", {...context(), source:"family_directory", value:target.value,
        result_count:document.querySelectorAll(".coFamilyGarden .coFamilyCell").length});
    }
  }
  function listen(type, fn, options) { document.addEventListener(type, fn, options); }
  for (const type of ["keydown", "pointerdown", "wheel", "touchstart"]) listen(type, intent, {capture:true, passive:true});
  listen("cancel", e => {if (e.target === $("detailDialog") && visit) closeReason = "escape";}, true);
  listen("pointerover", e => {
    if (active() && e.target.closest?.(".sp-chip, .sp-chart-pie [data-color-index], .coScatterFamily")) {
      input = e.pointerType === "touch" ? "touch" : "pointer"; inputAt = clock();
    }
  }, true);
  listen("change", e => { if (e.target.id === "arrangement") setTrigger("arrangement"); }, true);
  listen("change", onChange);
  listen("click", onClick);
  listen("click", e => {
    const button = e.target.closest?.(".exRailControls [data-rail-direction]");
    if (button && !ignored(button)) startRail(button, "group_" + button.dataset.railDirection);
  }, true);
  listen("change", e => {if (e.target.id === "exGroupJump") startRail(e.target, "group_jump");}, true);
  listen("input", e => {if (e.target.id === "exGroupRange") startRail(e.target, "group_range");}, true);
  listen("input", e => {if (!ignored(e.target) && !e.isComposing) collectSearch(e.target);});
  listen("compositionstart", e => {
    if (!active() || !e.target.matches?.(searchFields)) return;
    composing.add(e.target);
    if (search?.target === e.target) clearTimeout(searchTimer);
  });
  listen("compositionend", e => {
    if (!e.target.matches?.(searchFields)) return;
    composing.delete(e.target);
    collectSearch(e.target);
  });
  listen("focusout", e => {
    if (e.target.matches?.(searchFields) && !composing.has(e.target)) finishSearch("blur");
  });
  listen("scroll", scrolling, {capture:true, passive:true});
  function visibility() {
    if (!active()) return;
    if (document.hidden || covered) {
      const reason = covered ? "end_prompt" : "hidden";
      endRing(reason); endPhoto(reason); finishRail(reason); finishSearch(reason); finishScroll();
      if (visit && visit.visible !== null) {visit.visibleMs += sessionTime() - visit.visible; visit.visible = null;}
    } else if (visit && visit.visible === null) visit.visible = sessionTime();
  }
  listen("visibilitychange", visibility);
  listen("atlas-study-end-prompt", () => {covered = true; visibility();});
  listen("atlas-study-end-cancel", () => {covered = false; visibility();});
  listen("atlas-study-ready", start);
  listen("atlas-study-stop", e => finish(e.detail?.reason === "page_leave" ? "page_leave" : "study_stop"));
  listen("DOMContentLoaded", start);
  window.addEventListener("pagehide", () => finish("page_leave"));
  window.addEventListener("pageshow", start);
  function analysisSelection(source, value) {
    record("analysis_selection", {...context(), source, value, input:recentInput()});
  }
  window.AtlasStudyInteraction = {detailOpened, detailClosed, detailView, colour, ringPreview, endRing, photoPreview, endPhoto, analysisSelection,
    navigationChanged, failure, flush: finish};
  start();
})();
