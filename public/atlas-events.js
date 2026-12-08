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
  const querySources = new Set(["catalog_photo", "group_photo", "analysis_ring", "habitat_intersection", "compare_detail"]);
  let started = false, covered = false, lastNav = null, visit = null, suspended = null;
  let comparison = null, marked = null, pickStep = "", lastBirdTarget = null;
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
  function namedBirds(data) {
    const first = birdFields(data.first_bird_id);
    const second = birdFields(data.second_bird_id);
    return {first_bird_id:first?.bird_id ?? null, first_bird_name:first?.bird_name || "",
      second_bird_id:second?.bird_id ?? null, second_bird_name:second?.bird_name || ""};
  }
  function surfaceContext() {
    const fields = comparison ? {...comparison.fields} : {};
    if (marked) fields.marked_bird_id=marked.bird_id;
    if (pickStep) fields.pick_step=pickStep;
    if (visit) return {...fields, detail_surface:"single", bird_id:visit.entry.bird_id,
      bird_name:visit.entry.bird_name, visit_id:visit.entry.visit_id, side:visit.entry.side || ""};
    return comparison ? {...fields,detail_surface:"comparison"} : fields;
  }
  function entryOrigin(data, id) {
    const fromDetail = data.source==="bird_detail" ? visit?.entry : null;
    const clicked = lastBirdTarget?.bird_id===Number(id) && elapsed(lastBirdTarget.at)<1500 ? lastBirdTarget : null;
    return {entry_source:data.entry_source || fromDetail?.original_source || fromDetail?.source || data.source || "",
      entry_group_type:data.entry_group_type || fromDetail?.entry_group_type || clicked?.entry_group_type || "",
      entry_group:data.entry_group || fromDetail?.entry_group || clicked?.entry_group || ""};
  }
  function pairOrigins(data) {
    const second=entryOrigin(data,data.second_bird_id);
    return {first_source:marked?.source || "",first_entry_source:data.first_entry_source || marked?.entry_source || "",
      first_entry_group_type:data.first_entry_group_type || marked?.entry_group_type || "",
      first_entry_group:data.first_entry_group || marked?.entry_group || "",
      second_entry_source:second.entry_source,entry_group_type:second.entry_group_type,entry_group:second.entry_group};
  }
  function comparisonEvent(type, data) {
    if (!active() || !data?.compare_id) return;
    const id = String(data.compare_id);
    if (type === "compare_open") {
      if (comparison?.fields.compare_id === id) return;
      const objects = namedBirds(data);
      if (!objects.first_bird_id || !objects.second_bird_id || objects.first_bird_id === objects.second_bird_id) return;
      if (comparison) closeComparison("replaced");
      endPhoto(type); endRing(type); finishScroll(); finishRail(type); finishSearch(type);
      comparison = {fields:{compare_id:id,...objects,...pairOrigins(data),first_visit_id:id+":first",second_visit_id:id+":second"},
        suspended:false};
    } else if (comparison?.fields.compare_id !== id) return;
    if (type === "compare_suspend" || type === "compare_resume") {
      const next = type === "compare_suspend";
      if (comparison.suspended === next) return;
      comparison.suspended = next;
      if (next) comparison.coveredBird = birdFields(data.bird_id);
    }
    const coveredBird = type === "compare_suspend" || type === "compare_resume" ? comparison.coveredBird : null;
    record(type, {...context(), ...comparison.fields, detail_surface:"comparison",
      ...(coveredBird ? {...coveredBird,side:coveredBird.bird_id===comparison.fields.first_bird_id ? "first" : "second"} : {}),
      source:data.source || "comparison", reason:data.reason || "", input:recentInput()});
    if (type === "compare_close") comparison = null;
  }
  function closeComparison(reason) {
    if (comparison) comparisonEvent("compare_close", {compare_id:comparison.fields.compare_id,reason});
  }
  function pickerEvent(type, data) {
    if (!active() || !data) return;
    if (type === "mark_change") {
      const bird = birdFields(data.bird_id), previous = birdFields(data.previous_bird_id);
      const reason=data.reason || (data.source==="bird_detail" ? "detail_button" : data.action==="clear" ? "clear_button" : "first_pick");
      const origin=bird ? entryOrigin(data,bird.bird_id) : marked || {};
      record(type, {...context(), action:data.action, source:data.source, reason, input:recentInput(),
        entry_source:origin.entry_source,entry_group_type:origin.entry_group_type,entry_group:origin.entry_group,
        bird_id:bird?.bird_id ?? null, bird_name:bird?.bird_name || "",
        previous_bird_id:previous?.bird_id ?? null, previous_bird_name:previous?.bird_name || ""});
      marked=bird ? {...bird,...origin,source:data.source} : null;
      if (bird && pickStep==="first") pickStep="second";
    } else {
      if (data.action==="start" && data.source==="bird_detail" && visit) closeReason="select_partner";
      const origins=data.action==="select" ? pairOrigins(data) : {};
      if (data.action==="start") pickStep=data.step || "";
      if (data.action==="cancel" || data.action==="select") pickStep="";
      record(type, {...context(), ...namedBirds(data), ...origins, action:data.action, step:data.step || "",
        source:data.source, input:recentInput()});
    }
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
    if (!active() || document.hidden || covered || $("detailDialog").open || comparison) return;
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
    entry.detail_surface = "single";
    if (source === "compare_detail" && comparison) {
      const {fields} = comparison;
      const side = fields.first_bird_id === species.bird_id ? "first" : fields.second_bird_id === species.bird_id ? "second" : null;
      if (side) Object.assign(entry,{compare_id:fields.compare_id,side,visit_id:fields[side+"_visit_id"]});
    }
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
    else if (node.closest?.("#birdCompareDialog")) region = "comparison";
    else if (node.closest?.(".gridViewport, .exGroupRail, .exScopedFlock")) region = "atlas_grid";
    else return;
    if (scroll && scroll.region !== region) finishScroll();
    if (!scroll) scroll = {...context(), ...surfaceContext(), region, input:recentInput(), start:clock(),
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
    closeComparison(reason);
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
    const dialog = $("detailDialog"), pair = $("birdCompareDialog");
    const compareAvailable = Boolean(pair && typeof window.AtlasBirdCompare?.intercept==="function" &&
      typeof $("startBirdCompare")?.onclick==="function");
    const restored = e?.persisted || suspended || Object.values(criteria).some(Boolean) || $("detailDialog")?.open ||
      lastNav.arrangement !== "catalog" || lastNav.view !== "atlas" || $("search").value || $("colorSort").value !== "light";
    record("initial_state", {...lastNav, ...criteria, source: restored ? "restored" : "default", result_count: matched(),
      interface_version:pair ? "B-photo-mark-compare-1" : "B-photo", compare_available:compareAvailable,
      query_length: Array.from($("search").value.trim()).length, colour_sort: $("colorSort").value,
      family_order: document.querySelector("#familyOrderField input:checked")?.value || "", display: "photos"});
    if (pair?.open && pair.dataset.compareId) {
      const {compareId,firstBirdId,secondBirdId} = pair.dataset;
      comparisonEvent("compare_open", {compare_id:compareId,first_bird_id:firstBirdId,second_bird_id:secondBirdId,
        source:"restored",reason:"restored"});
      if (dialog.open && dialog.dataset.entrySource==="compare_detail") {
        comparisonEvent("compare_suspend", {compare_id:compareId,source:"restored",reason:"single_detail",bird_id:dialog.dataset.birdId});
      }
    }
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
  const clickRegions = [
    ["#studyGate","exit_confirm"], ["#studyDock","study_controls"], ["#detailDialog","detail"],
    ["#birdCompareDialog","comparison"], ["#markedBirdBar","marked_bar"], ["#analysisPanel","analysis"],
    ["#ecologyAtlas","group_atlas"], ["#grid","atlas_grid"], [".filters","toolbar"],
    ["#explorerNav","view_switch"], [".masthead","header"], [".catalog","catalog"]
  ];
  const nativeControls = "button,a[href],input,select,textarea,summary";
  const customControls = "[role=button],[role=link],[role=option],[role=tab],[role=checkbox],[role=radio],.avRingOpensBird[role=slider]";
  const chartTargets = "svg [data-color-index],svg [data-bird-id],[data-group-key],[data-province],.coScatterFamily";
  const semanticTarget = nativeControls + "," + customControls + "," + chartTargets;
  const compact = value => typeof value === "string" ? value.replace(/\s+/g," ").trim().slice(0,100) : "";
  let lastLabelControl=null, lastLabelTime=-Infinity, secondaryRecorded=false;
  function clickLocation(e, keyboard=false) {
    if (!active() || !e.isTrusted || !(e.target instanceof Element)) return;
    const target=e.target;
    const label=target.closest("label");
    const primaryClick=e.type==="click" && e.button===0;
    if (primaryClick && !keyboard && e.detail===0 && target===lastLabelControl && clock()-lastLabelTime<80) return;
    if (primaryClick && !keyboard && label?.control && target!==label.control) {
      lastLabelControl=label.control; lastLabelTime=clock();
    }
    const element=target.closest(semanticTarget) || label?.control || target;
    const input=keyboard || (e.type==="click" && e.detail===0 && !e.pointerType) ? "keyboard" :
      e.pointerType==="touch" || e.sourceCapabilities?.firesTouchEvents ? "touch" :
      e.pointerType==="pen" ? "pen" : "mouse";
    const region=clickRegions.find(([selector])=>target.closest(selector))?.[1] || "page";
    const button=input==="keyboard" || input==="touch" ? "none" :
      ["left","middle","right","back","forward"][e.button] || "unknown";
    const fields={...context(),...surfaceContext(),region,input,button};
    const node=element.localName;
    const link=target.closest("a[href]");
    const role=element.getAttribute("role");
    fields.target_role = role || (link ? "link" : element.matches("input") ? (element.type==="search" ? "searchbox" : element.type) :
      element.matches("select") ? "combobox" : element.matches("button,summary,textarea") ? node :
      element.matches("[data-color-index]") ? "colour" : element.matches(chartTargets) ? "chart_item" :
      target.closest("svg,canvas,img") ? "graphic" : /^(p|span|strong|small|em|h[1-6]|dt|dd|figcaption)$/.test(node) ? "text" : "background");
    const linkText=link && !/^(?:https?:|mailto:)/i.test(link.textContent.trim()) ? link.textContent : "";
    const labelText=element.getAttribute("aria-label") || element.getAttribute("title") || linkText ||
      (element.matches("button,summary,"+customControls) ? element.textContent : "");
    fields.target_label=compact(labelText) || (link ? "资料链接" : "");
    if (element.id) fields.target_id=element.id;
    if (target.id && target!==element) fields.hit_id=target.id;
    const section=target.closest("section,figure");
    const sectionHeading=section?.querySelector(":scope > h2,:scope > h3,:scope > figcaption");
    if (sectionHeading) fields.target_section=compact(sectionHeading.textContent);
    const item=target.closest("[data-bird-id],.tile[data-id],.exBird[data-id],.coSharedBird[data-id]") ||
      (input==="keyboard" && target.matches(".avRingOpensBird") ? target.querySelector(".avSelected[data-bird-id]") : null);
    const species=birdFields(item?.dataset.birdId || item?.dataset.id);
    if (species) Object.assign(fields,species);
    const side=target.closest("[data-side]")?.dataset.side;
    if (side==="first" || side==="second") fields.side=side;
    const group=target.closest("[data-group-key],[data-province],.orderColumn[data-family]");
    if (group) fields.target_group=group.dataset.groupKey || group.dataset.province || group.dataset.family;
    if (species && ["atlas_grid","group_atlas","analysis"].includes(region)) {
      const intersection=target.closest(".coConnectionLayout")?.dataset.selection;
      fields.entry_group=intersection || fields.target_group || fields.group || "";
      fields.entry_group_type=intersection ? "habitat_intersection" : fields.entry_group ? fields.arrangement : "";
      lastBirdTarget={...species,entry_group:fields.entry_group,entry_group_type:fields.entry_group_type,at:clock()};
    }
    const colour=target.closest("[data-color-index]")?.dataset.colorIndex;
    if (colour!==undefined && /^[0-4]$/.test(colour)) fields.color_index=Number(colour);
    if (link) {
      const dest=new URL(link.href,document.baseURI);
      if ((dest.protocol==="https:" || dest.protocol==="http:") && dest.origin!==location.origin) {
        fields.href_host=dest.hostname; fields.href_path=dest.pathname;
      }
    }
    if (input!=="keyboard" && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
      const ratio=(point,extent)=>Number(Math.max(0,Math.min(1,point/Math.max(1,extent))).toFixed(3));
      fields.x_ratio=ratio(e.clientX,innerWidth); fields.y_ratio=ratio(e.clientY,innerHeight);
    }
    record("click_position",fields);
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
  listen("mousedown",e=>{if (e.isTrusted && e.button===2) secondaryRecorded=false;},true);
  function pointerClick(e) {
    if (!active() || !e.isTrusted) return;
    if (e.type==="contextmenu" && e.button!==2) return;
    if (e.button===2) {
      // Chrome can send contextmenu and auxclick for the same physical press.
      if (secondaryRecorded) return;
      secondaryRecorded=true;
    }
    clickLocation(e);
  }
  for (const type of ["click","auxclick","contextmenu"]) listen(type,pointerClick,true);
  listen("keydown",e=>{
    if (e.repeat || e.isComposing || (e.key!=="Enter" && e.key!==" ")) return;
    if (e.target.closest?.(customControls) && !e.target.closest(nativeControls)) clickLocation(e,true);
  },true);
  listen("atlas-mark-change",e=>pickerEvent("mark_change",e.detail));
  listen("atlas-compare-pick",e=>pickerEvent("compare_pick",e.detail));
  for (const action of ["open","suspend","resume","close"]) {
    listen("atlas-compare-"+action,e=>comparisonEvent("compare_"+action,e.detail));
  }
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
  window.AtlasStudyInteraction = {detailOpened, detailClosed, detailView, colour, ringPreview, endRing, photoPreview, endPhoto, analysisSelection, surfaceContext,
    navigationChanged, failure, flush: finish};
  start();
})();
