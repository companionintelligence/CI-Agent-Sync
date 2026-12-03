// The page talks only to its own loopback server.
const list = document.getElementById("notes");
const status = document.getElementById("status");
const count = document.getElementById("count");

async function send(event) {
  const response = await fetch("/api/events", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(event) });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || "Not allowed");
  return body;
}

function render(state) {
  const live = state.notes.filter((note) => !note.archived);
  count.textContent = `${live.length} live, ${state.notes.length - live.length} archived, limit ${state.limit}.`;
  list.replaceChildren(...live.map((note) => {
    const item = document.createElement("li");
    const text = document.createElement("p");
    text.textContent = note.text;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Archive";
    button.addEventListener("click", async () => render(await send({ type: "archive", id: note.id })));
    item.append(text, button);
    return item;
  }));
}

document.getElementById("add").addEventListener("submit", async (event) => {
  event.preventDefault();
  const field = document.getElementById("text");
  try {
    render(await send({ type: "add", text: field.value }));
    field.value = "";
    status.textContent = "Saved locally.";
  } catch (error) {
    status.textContent = error.message;
  }
});

render(await (await fetch("/api/notes")).json());
