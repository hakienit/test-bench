"use strict";
// The Updates page's only bridge to the shell (static/updates.html, ADR 0020): fixed message names, values coerced
// before they are sent. The token is write-only: no method returns it.
const { contextBridge, ipcRenderer } = require("electron");

const send = (name, value) => (value === undefined ? ipcRenderer.send(name) : ipcRenderer.send(name, value));

contextBridge.exposeInMainWorld("testBenchUpdates", {
  /** Calls `callback` with the current state now and with every change (UpdatesState, see src/updates.ts). */
  onState(callback) {
    ipcRenderer.on("updates:state", (_event, state) => callback(state));
    send("updates:ready");
  },
  check: () => send("updates:check"),
  download: () => send("updates:download"),
  cancel: () => send("updates:cancel"),
  later: () => send("updates:later"),
  skip: () => send("updates:skip"),
  install: () => send("updates:install"),
  setOptions(options) {
    const value = Object(options);
    const next = {};
    if ("autoCheck" in value) next.autoCheck = Boolean(value.autoCheck);
    if ("includePrerelease" in value) next.includePrerelease = Boolean(value.includePrerelease);
    send("updates:options", next);
  },
  storeToken: (value) => send("updates:token", String(value)),
  removeToken: () => send("updates:token-remove"),
  openReleasePage: () => send("updates:release-page"),
  copyCommand: () => send("updates:copy-command"),
});
