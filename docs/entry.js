(() => {
  "use strict";
  const status = document.getElementById("availability");
  const retry = document.getElementById("retry");
  let backend;
  try {
    const url = new URL(window.BIRD_ATLAS_BACKEND_ORIGIN);
    if (url.protocol === "https:" && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash) {
      backend = url.origin;
    }
  } catch (_) {}
  if (!backend) return;
  const entry = status.parentElement.querySelector("a");
  entry.href = backend + "/";
  entry.textContent = "打开正式实验入口";
  document.querySelector("main").setAttribute("aria-label","实验登记");

  async function check() {
    retry.disabled = true;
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
      window.location.replace(backend + "/");
    } catch (_) {
      status.textContent = "暂时无法连接实验服务。您可直接打开正式入口或重试连接。";
      retry.hidden = false;
    } finally {
      clearTimeout(timeout);
      retry.disabled = false;
    }
  }
  retry.onclick = check;
  check();
})();
