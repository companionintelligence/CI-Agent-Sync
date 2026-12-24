// The desktop shell's first page. It only shows progress, or why the console did not start,
// and asks the shell to retry. The console itself replaces this page once it answers.
const invoke = window.__TAURI__?.core?.invoke;
const $ = (id) => document.getElementById(id);

function showStarting() {
  $("title").textContent = "Starting the console…";
  $("detail").textContent = "Starting the local Agent Sync console.";
  for (const id of ["error", "actions", "hints"]) $(id).hidden = true;
  $("progress").hidden = false;
}

function showError(message) {
  $("title").textContent = "The console is not running";
  $("detail").textContent = "Nothing was changed. Fix the cause below, then retry.";
  $("error").textContent = message;
  for (const id of ["error", "actions", "hints"]) $(id).hidden = false;
  $("progress").hidden = true;
  $("retry").focus();
}

window.showError = showError;

$("retry").addEventListener("click", () => {
  showStarting();
  invoke?.("retry");
});

if (invoke) {
  invoke("status").then((message) => { if (message) showError(message); });
  // The command for the same console in a browser: the installed app has no ./bin checkout.
  invoke("browser_command").then((command) => {
    if (command) $("browser-command").textContent = command;
    else $("browser-hint").remove();
  });
} else {
  showError("This page is the desktop shell's start page. Open the CI Agent Sync app, or run ./bin/agent-atlas --open for the console in a browser.");
}
