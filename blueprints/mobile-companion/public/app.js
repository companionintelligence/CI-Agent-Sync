// The phone app. It talks only to the computer that served it. The pairing key and the jots
// stay in this phone's localStorage; nothing is sent anywhere else.
const KEY = "{{name}}.key";
const JOTS = "{{name}}.jots";
const link = document.getElementById("link");
const pairForm = document.getElementById("pair");
const paired = document.getElementById("paired");

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});

function show(device, message) {
  pairForm.hidden = Boolean(device);
  paired.hidden = !device;
  link.textContent = message ?? (device ? `Paired as #${device.id} ${device.label}.` : "Not paired.");
}

async function api(path, init = {}) {
  const key = localStorage.getItem(KEY);
  const headers = { ...(init.body ? { "content-type": "application/json" } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}) };
  const response = await fetch(path, { ...init, headers });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

async function hello() {
  if (!localStorage.getItem(KEY)) return show(null);
  try {
    const { status, body } = await api("/api/hello");
    if (status === 401) {
      localStorage.removeItem(KEY);
      return show(null, "This phone was unpaired on the computer.");
    }
    if (status !== 200) throw new Error(body.error);
    show(body.device);
  } catch {
    paired.hidden = false;
    pairForm.hidden = true;
    link.textContent = "Paired, but the computer is out of reach right now.";
  }
}

pairForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const code = document.getElementById("code").value.trim();
  const label = document.getElementById("label").value.trim();
  try {
    const { status, body } = await api("/api/pair", { method: "POST", body: JSON.stringify({ code, label }) });
    if (status !== 201) return show(null, body.error || "Pairing failed.");
    localStorage.setItem(KEY, body.key);
    pairForm.reset();
    show(body.device);
  } catch {
    show(null, "The computer is out of reach. Check the connection and try again.");
  }
});

document.getElementById("unpair").addEventListener("click", async () => {
  try {
    await api("/api/unpair", { method: "POST", body: "{}" });
  } finally {
    localStorage.removeItem(KEY);
    show(null, "Unpaired. Jots stay on this phone.");
  }
});

function jots() {
  try {
    const value = JSON.parse(localStorage.getItem(JOTS) ?? "[]");
    return Array.isArray(value) ? value.filter((jot) => typeof jot?.text === "string" && typeof jot?.at === "string") : [];
  } catch {
    return [];
  }
}

function renderJots() {
  const list = jots();
  document.getElementById("jots").replaceChildren(...list.map((jot, index) => {
    const item = document.createElement("li");
    const text = document.createElement("p");
    text.textContent = jot.text;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "quiet";
    remove.textContent = "Delete";
    remove.addEventListener("click", () => {
      localStorage.setItem(JOTS, JSON.stringify(list.filter((_, other) => other !== index)));
      renderJots();
    });
    item.append(text, remove);
    return item;
  }));
}

document.getElementById("jot").addEventListener("submit", (event) => {
  event.preventDefault();
  const field = document.getElementById("jot-text");
  const text = field.value.trim();
  if (!text) return;
  localStorage.setItem(JOTS, JSON.stringify([{ text, at: new Date().toISOString() }, ...jots()].slice(0, 200)));
  field.value = "";
  renderJots();
});

renderJots();
hello();
