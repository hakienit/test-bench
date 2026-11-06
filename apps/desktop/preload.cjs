"use strict";
// The launcher page's only bridge to the shell (static/launcher.js). The dashboard window gets no preload.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("testBench", {
  /** Calls `callback` with the current state now and with every change (`{ screen, ... }`, see src/logic.ts). */
  onState(callback) {
    ipcRenderer.on("state", (_event, state) => callback(state));
    ipcRenderer.send("launcher:ready");
  },
  submitPassphrase(value) {
    ipcRenderer.send("launcher:passphrase", String(value));
  },
  retry() {
    ipcRenderer.send("launcher:retry");
  },
  quit() {
    ipcRenderer.send("launcher:quit");
  },
});
