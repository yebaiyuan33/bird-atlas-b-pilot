(() => {
  "use strict";
  const status = document.getElementById("availability");
  const enter = document.getElementById("enter");
  const retry = document.getElementById("retry");
  let backend;
  try {
    const url = new URL(window.BIRD_ATLAS_BACKEND_ORIGIN);
    if (url.protocol === "https:" && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash) {
      backend = url.origin;
    }
  } catch (_) {}
  if (!backend) {
    status.textContent = "实验登记暂未开放。";
    return;
  }

  async function check(go) {
    enter.disabled = retry.disabled = true;
    status.textContent = "正在连接实验服务…";
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    try {
      const response = await fetch(backend + "/api/health", {
        method:"GET", cache:"no-store", credentials:"omit", redirect:"error",
        referrerPolicy:"no-referrer", signal:controller.signal
      });
      if (!response.ok) throw new Error();
      const health = await response.json();
      if (health.service !== "bird-atlas-b-pilot" || health.ready !== true) throw new Error();
      status.textContent = "实验服务已开放。进入登记后，按页面提示开始浏览。";
      enter.hidden = false;
      retry.hidden = true;
      if (go) window.location.assign(backend + "/");
    } catch (_) {
      status.textContent = "暂时无法连接记录服务。你可以稍后重试，或先打开图鉴预览。";
      enter.hidden = true;
      retry.hidden = false;
    } finally {
      clearTimeout(timeout);
      enter.disabled = retry.disabled = false;
    }
  }
  enter.onclick = () => check(true);
  retry.onclick = () => check(false);
  check(false);
})();
