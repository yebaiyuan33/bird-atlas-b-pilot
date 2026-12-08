/* One bird may stay marked while the atlas is reorganized. Comparing is a separate, explicit action. */
(() => {
  "use strict";
  const byId = id => document.getElementById(id);
  const bar = byId("markedBirdBar"), dialog = byId("birdCompareDialog"), single = byId("detailDialog");
  const selectors = ".tile[data-id], .exBird[data-id], .coSharedBird[data-id]";
  let marked = null, markOrigin = null, picking = "", shownBird = null, pair = null, returnTo = null;
  let openSingle, pairLink = null, suspended = false, sequence = 0;

  function emit(type, data) {
    document.dispatchEvent(new CustomEvent("atlas-" + type, {detail:data}));
  }
  function element(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function decorate(node, id) {
    const on = marked !== null && Number(id) === marked.id;
    node.classList.toggle("is-bird-marked", on);
    const ids = (node.getAttribute("aria-describedby") || "").split(/\s+/).filter(id => id && id !== "markedBirdName");
    if (on) ids.push("markedBirdName");
    if (ids.length) node.setAttribute("aria-describedby", ids.join(" "));
    else node.removeAttribute("aria-describedby");
  }
  function sync() {
    for (const node of document.querySelectorAll(".is-bird-marked")) {
      if (Number(node.dataset.id) !== marked?.id) decorate(node, node.dataset.id);
    }
    if (!marked) return;
    for (const node of document.querySelectorAll('[data-id="' + marked.id + '"]')) {
      if (node.matches(selectors) && !node.classList.contains("is-bird-marked")) decorate(node, marked.id);
    }
  }
  function update() {
    const present = !!marked, choosing = !!picking;
    bar.hidden = !present && !choosing;
    bar.dataset.markedBirdId = present ? String(marked.id) : "";
    byId("startBirdCompare").hidden = present || choosing;
    const photo = byId("markedBirdPhoto");
    photo.hidden = !present;
    if (present) {
      const url = window.ATLAS_THUMBNAILS?.[marked.id] || marked.assets[1];
      if (photo.getAttribute("src") !== url) photo.src = url;
    } else photo.removeAttribute("src");
    byId("markedBirdName").textContent = present ? "已标记：" + marked.name : "双鸟对比";
    byId("markPickHint").textContent = picking === "first" ? "请从图谱选择第一只鸟。" :
      picking === "second" ? "请从图谱选择另一只鸟。" : "";
    byId("chooseMarkedPartner").hidden = !present || choosing;
    byId("cancelBirdPicking").hidden = !choosing;
    byId("clearMarkedBird").hidden = !present;
    if (shownBird) {
      const same = shownBird.id === marked?.id;
      const mark = byId("markDetailBird");
      mark.textContent = same ? "取消标记" : present ? "改为标记这只鸟" : "标记这只鸟";
      mark.setAttribute("aria-pressed",String(same));
      byId("pickMarkedPartner").hidden = !same || dialog.open;
    }
  }
  function entry(source, group) {
    return {entry_source:source, entry_group_type:group?.type || "", entry_group:group?.key || ""};
  }
  function firstEntry() {
    return {first_entry_source:markOrigin?.entry_source || "", first_entry_group_type:markOrigin?.entry_group_type || "",
      first_entry_group:markOrigin?.entry_group || ""};
  }
  function markBird(next, source, reason, origin) {
    const previous = marked;
    if (previous?.id === next?.id) return;
    marked = next;
    markOrigin = next ? origin : null;
    update(); sync();
    emit("mark-change", {action:next ? previous ? "replace" : "set" : "clear",
      bird_id:next?.id ?? null, previous_bird_id:previous?.id ?? null, source, reason, ...origin});
  }
  function beginPick(source) {
    if (pair || picking) return;
    picking = marked ? "second" : "first";
    update();
    emit("compare-pick",{action:"start",step:picking,first_bird_id:marked?.id ?? null,source,...firstEntry()});
    if (!single.open) byId("cancelBirdPicking").focus({preventScroll:true});
  }
  function cancelPick(source) {
    if (!picking) return;
    const step = picking;
    picking = "";
    update();
    emit("compare-pick",{action:"cancel",step,first_bird_id:marked?.id ?? null,source});
  }
  function bookmarkPosition() {
    const opener = document.activeElement;
    const pageX = window.scrollX, pageY = window.scrollY;
    const scrollers = [...document.querySelectorAll(".gridViewport, .exGroupRail, .exScopedFlock, .orderBand")]
      .filter(node => node.scrollLeft || node.scrollTop || node.contains(opener))
      .map(node => [node,node.scrollLeft,node.scrollTop]);
    return () => {
      if (opener?.isConnected && !opener.disabled) opener.focus({preventScroll:true});
      else byId("chooseMarkedPartner").focus({preventScroll:true});
      for (const [node,x,y] of scrollers) if (node.isConnected) node.scrollTo(x,y);
      window.scrollTo(pageX,pageY);
    };
  }
  function facts(bird) {
    const grid = element("dl","pair-facts");
    for (const [label,value] of [["目",bird.ord],["科",bird.fam],["保护等级","国家" + bird.level + "保护"]]) {
      const row = element("div","");
      row.append(element("dt","",label),element("dd","",value)); grid.append(row);
    }
    return grid;
  }
  function palette(bird) {
    const panel = element("section","pair-palette"), colours = element("ol","pair-swatches");
    panel.append(element("h4","","照片五色"),colours);
    const shares = window.AtlasPie.shares(bird);
    for (const {hex,index} of window.AtlasSort.palette(bird,"light")) {
      const item = element("li",""), ink = element("i","");
      ink.setAttribute("aria-hidden","true"); ink.style.backgroundColor = hex;
      item.append(ink,element("span","pair-hex",hex),element("strong","", shares ? (shares[index]*100).toFixed(1) + "%" : "暂无比例"));
      colours.append(item);
    }
    return panel;
  }
  function column(bird, side) {
    const card = element("article","pair-bird"), identity = element("header","pair-bird-heading");
    card.dataset.birdId = String(bird.id); card.dataset.side = side;
    const name = element("h3","",bird.name), latin = element("p","pair-latin",bird.sci);
    name.id = "pair-title-" + side; card.setAttribute("aria-labelledby",name.id); latin.lang = "la";
    const read = element("button","pair-read-detail","查看完整详情 ↗");
    read.type = "button"; read.dataset.birdId = String(bird.id);
    read.setAttribute("aria-label","查看" + bird.name + "的完整详情"); read.setAttribute("aria-haspopup","dialog");
    read.addEventListener("click", () => {
      if (!pair || single.open) return;
      suspended = true; pairLink = read;
      emit("compare-suspend",{...pair,reason:"single_detail",bird_id:bird.id});
      openSingle(bird,"compare_detail");
    });
    identity.append(name,latin,read);
    const figure = element("figure","pair-photo"), photo = element("img","");
    photo.alt = bird.name + "的参考照片"; photo.src = bird.assets[1]; figure.append(photo);
    const intro = element("section","pair-intro");
    intro.append(element("h4","","物种简介"),element("p","",window.BIRD_INTROS?.[bird.id]?.zh || "暂无简介"));
    const ecology = window.AtlasEcology.render(bird,{full:true,concise:true});
    const sources = window.AtlasEcology.renderSources(bird,{inline:true});
    card.append(identity,figure,facts(bird),palette(bird),intro,ecology);
    if (sources) card.append(sources);
    return card;
  }
  function showPair(bird, source, origin) {
    if (dialog.open || !marked || bird.id === marked.id) return;
    returnTo = bookmarkPosition();
    const first = marked;
    const record = {compare_id: String(Date.now())+"-"+(++sequence), first_bird_id:first.id,
      second_bird_id:bird.id, source, ...firstEntry(), ...origin};
    byId("birdCompareColumns").replaceChildren(column(first,"first"),column(bird,"second"));
    dialog.dataset.compareId = record.compare_id;
    dialog.dataset.firstBirdId = String(first.id); dialog.dataset.secondBirdId = String(bird.id);
    dialog.showModal(); dialog.scrollTop = 0;
    pair = record;
    emit("compare-open",{...pair,reason:"selected_pair"});
  }
  function intercept(bird, source, group) {
    if (!picking) return false;
    const origin = entry(source, group);
    if (picking === "first") {
      picking = "second";
      markBird(bird,source,"first_pick",origin);
    } else if (bird.id === marked.id) {
      byId("markPickHint").textContent = "这只鸟已标记，请选择另一种。";
      emit("compare-pick",{action:"same_bird",step:"second",first_bird_id:marked.id,source,...firstEntry(),...origin});
    } else {
      picking = ""; update();
      emit("compare-pick",{action:"select",step:"second",first_bird_id:marked.id,second_bird_id:bird.id,source,...firstEntry(),...origin});
      showPair(bird,source,origin);
    }
    return true;
  }
  function closePair(reason) {
    if (!pair || single.open) return;
    dialog.close(reason);
    const previous = pair;
    pair = null; suspended = false; pairLink = null;
    emit("compare-close",{...previous,reason});
    const restore = returnTo; returnTo = null;
    restore?.();
    byId("birdCompareColumns").replaceChildren();
    delete dialog.dataset.compareId; delete dialog.dataset.firstBirdId; delete dialog.dataset.secondBirdId;
    update();
  }
  function showDetail(bird, source) {
    shownBird = bird;
    byId("closeDetail").textContent = source === "compare_detail" ? "← 返回双鸟对比" : "← 返回总览";
    update();
  }
  function afterDetailClose() {
    shownBird = null;
    if (!suspended || !pair || !dialog.open) return false;
    suspended = false;
    pairLink?.focus({preventScroll:true});
    emit("compare-resume",{...pair,reason:"single_detail_closed"});
    return true;
  }
  function connect(openBird) {
    openSingle = openBird;
    byId("startBirdCompare").onclick = () => beginPick("toolbar");
    byId("chooseMarkedPartner").onclick = () => beginPick("mark_bar");
    byId("cancelBirdPicking").onclick = () => {
      cancelPick("cancel_button");
      (marked ? byId("chooseMarkedPartner") : byId("startBirdCompare")).focus({preventScroll:true});
    };
    byId("clearMarkedBird").onclick = () => {
      cancelPick("clear_mark");
      markBird(null,"mark_bar","clear_button",entry("mark_bar"));
      byId("startBirdCompare").focus({preventScroll:true});
    };
    byId("markDetailBird").onclick = () => {
      if (shownBird) {
        const origin = entry(single.dataset.entrySource,{type:single.dataset.entryGroupType,key:single.dataset.entryGroup});
        markBird(shownBird.id === marked?.id ? null : shownBird,"bird_detail","detail_button",origin);
      }
    };
    byId("pickMarkedPartner").onclick = () => {
      if (shownBird?.id !== marked?.id || !marked) return;
      beginPick("bird_detail"); single.close();
    };
    byId("closeBirdCompare").onclick = () => closePair("return_button");
    dialog.addEventListener("cancel", e => {e.preventDefault(); closePair("escape");});
    dialog.addEventListener("click", e => {if(e.target===dialog)closePair("backdrop");});
    document.addEventListener("keydown", e => {
      if (e.key !== "Escape" || !picking || document.querySelector("dialog[open]")) return;
      e.preventDefault(); cancelPick("escape");
      (marked ? byId("chooseMarkedPartner") : byId("startBirdCompare")).focus({preventScroll:true});
    });
    update();
  }
  window.AtlasBirdCompare = {connect, sync, decorate, intercept, showDetail, afterDetailClose};
})();
