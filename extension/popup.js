const $ = (id) => document.getElementById(id);

function setStatus(message, kind = "") {
  const el = $("status");
  el.textContent = message;
  el.className = kind;
}

async function restore() {
  const saved = await chrome.storage.local.get(["server", "key", "label"]);
  $("server").value = saved.server || "http://127.0.0.1:18620";
  $("key").value = saved.key || "";
  $("label").value = saved.label || "";
}

function wantedDomain(domain) {
  const d = String(domain || "").replace(/^\./, "");
  return d === "rudder.chat" || d.endsWith(".rudder.chat") ||
    d === "tokenharbor.ai" || d.endsWith(".tokenharbor.ai");
}

async function collectCookies() {
  const all = await chrome.cookies.getAll({});
  const cookies = all.filter((c) => wantedDomain(c.domain));
  cookies.sort((a, b) => (a.domain + a.path).localeCompare(b.domain + b.path));
  const seen = new Map();
  for (const c of cookies) seen.set(c.name, c.value);
  return [...seen.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
}

$("import").onclick = async () => {
  const server = $("server").value.trim().replace(/\/+$/, "");
  const key = $("key").value.trim();
  const label = $("label").value.trim();
  if (!server) return setStatus("Gateway URL is required", "err");
  if (!key) return setStatus("API key is required", "err");

  chrome.storage.local.set({ server, key, label });
  $("import").disabled = true;
  try {
    setStatus("Reading cookies…");
    const cookies = await collectCookies();
    if (!cookies) throw new Error("no rudder.chat / tokenharbor.ai cookies found; sign in first");

    setStatus("Sending to gateway…");
    const res = await fetch(`${server}/admin/accounts`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        label: label || `browser-${new Date().toISOString().slice(0, 16)}`,
        cookies,
        userAgent: navigator.userAgent,
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(data?.failed?.[0]?.error || data?.error || `HTTP ${res.status}`);
    }
    const account = data?.created?.[0];
    setStatus(`Imported ${account?.cookieCount ?? "?"} cookies`, "ok");
  } catch (err) {
    setStatus(err.message, "err");
  } finally {
    $("import").disabled = false;
  }
};

restore();
