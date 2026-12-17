// 工具失败记录抽屉：独立于任务中心，展示 project-skills 工具的失败执行卡片，供复盘分析。
(() => {
  const sheet = document.createElement("style");
  sheet.textContent = [
    "#ff-toggle{position:fixed;right:22px;bottom:150px;z-index:2500;background:#b45309;color:white;border:0;border-radius:999px;padding:12px 18px;box-shadow:0 6px 24px #1113;cursor:pointer}",
    "#ff-drawer{position:fixed;z-index:2501;right:16px;bottom:72px;top:16px;width:min(460px,calc(100vw - 32px));background:var(--bg-surface,#fff);color:var(--text-main,#111);border:1px solid var(--border,#ddd);box-shadow:0 18px 48px #0003;border-radius:16px;padding:18px;overflow:auto;font-size:14px;box-sizing:border-box}",
    "#ff-drawer[hidden]{display:none}",
    "#ff-drawer h2{font-size:18px;margin:0}",
    "#ff-drawer .ff-head{display:flex;align-items:center;justify-content:space-between}",
    "#ff-drawer button{border:1px solid var(--border,#ddd);background:var(--bg-subtle,#f6f6f6);color:var(--text-main,#111);border-radius:8px;padding:7px 10px;cursor:pointer}",
    "#ff-drawer .ff-card{border:1px solid var(--border,#ddd);border-left:4px solid #b45309;border-radius:10px;padding:10px;margin:10px 0;background:var(--bg-subtle,#fafafa)}",
    "#ff-drawer .ff-tool{display:inline-block;background:#b45309;color:#fff;border-radius:6px;padding:2px 8px;font-size:12px;font-weight:bold}",
    "#ff-drawer .ff-time{font-size:12px;color:var(--text-muted,#666);margin-left:8px}",
    "#ff-drawer .ff-error{margin:8px 0 4px;color:#b91c1c;font-weight:bold;overflow-wrap:anywhere}",
    "#ff-drawer .ff-input{font-size:12px;color:var(--text-muted,#666);overflow-wrap:anywhere;white-space:pre-wrap}",
    "#ff-drawer .ff-empty{color:var(--text-muted,#666);padding:20px 0;text-align:center}",
    "@media(max-width:600px){#ff-drawer{top:8px;right:8px;bottom:140px;width:calc(100vw - 16px)}#ff-toggle{top:64px;bottom:auto;right:110px}}",
  ].join("\n");
  document.head.appendChild(sheet);

  const toggle = document.createElement("button");
  toggle.id = "ff-toggle";
  toggle.textContent = "失败记录";
  toggle.setAttribute("aria-controls", "ff-drawer");
  toggle.setAttribute("aria-expanded", "false");

  const panel = document.createElement("aside");
  panel.id = "ff-drawer";
  panel.hidden = true;
  panel.setAttribute("aria-label", "工具失败记录");
  panel.innerHTML = [
    '<div class="ff-head"><h2>工具失败记录</h2><button type="button" id="ff-close">关闭</button></div>',
    '<p class="ff-muted" style="color:var(--text-muted,#666);font-size:12px">project-skills 工具的失败执行，含安全拦截与报错。复盘后优化指引或工具，避免重复出现。</p>',
    '<div class="ff-actions" style="margin:10px 0"><button type="button" id="ff-refresh">刷新</button></div>',
    '<div id="ff-list"><div class="ff-empty">加载中…</div></div>',
  ].join("");
  document.body.append(toggle, panel);

  const $ = (id) => document.getElementById(id);
  const list = $("ff-list");
  let timer = null;

  const el = (tag, text, cls) => {
    const node = document.createElement(tag);
    node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };

  function card(entry) {
    const box = document.createElement("div");
    box.className = "ff-card";
    const head = document.createElement("div");
    head.append(el("span", entry.tool ?? "未知工具", "ff-tool"), el("span", entry.at ?? "", "ff-time"));
    box.append(head, el("div", entry.error ?? "（无错误信息）", "ff-error"));
    if (entry.input) box.append(el("div", "输入：" + entry.input, "ff-input"));
    return box;
  }

  async function refresh() {
    try {
      const res = await fetch("/api/tool-failures");
      if (!res.ok) throw new Error("HTTP " + res.status);
      const data = await res.json();
      const failures = Array.isArray(data.failures) ? data.failures : [];
      list.replaceChildren();
      if (!failures.length) {
        list.append(el("div", "暂无失败记录。工具安全拦截和报错会出现在这里。", "ff-empty"));
        return;
      }
      for (const entry of failures) list.append(card(entry));
    } catch (error) {
      list.replaceChildren(el("div", "读取失败：" + error.message, "ff-empty"));
    }
  }

  function open(state) {
    panel.hidden = !state;
    toggle.setAttribute("aria-expanded", String(state));
    if (state) {
      refresh();
      if (!timer) timer = window.setInterval(() => { if (!panel.hidden) refresh(); }, 5000);
    } else if (timer) {
      window.clearInterval(timer);
      timer = null;
    }
  }

  toggle.addEventListener("click", () => open(panel.hidden));
  $("ff-close").addEventListener("click", () => open(false));
  $("ff-refresh").addEventListener("click", refresh);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !panel.hidden) open(false); });
})();
