"use strict";
// The update banner's only bridge to the shell (static/banner.html, ADR 0081): fixed message names, the one value
// coerced to a number before it is sent. Its own name, so the Updates window's bridge is never found here.
const { contextBridge, ipcRenderer } = require("electron");

const send = (name) => ipcRenderer.send(name);

contextBridge.exposeInMainWorld("testBenchBanner", {
  /** Calls `callback` with the current state now and with every change (BannerState, see src/updates.ts). */
  onState(callback) {
    ipcRenderer.on("banner:state", (_event, state) => callback(state));
    send("banner:ready");
  },
  update: () => send("banner:update"),
  cancel: () => send("banner:cancel"),
  later: () => send("banner:later"),
  skip: () => send("banner:skip"),
  copyCommand: () => send("banner:copy-command"),
  /** The page's height in CSS pixels; the shell clamps it. */
  fit: (height) => ipcRenderer.send("banner:fit", Math.round(Number(height))),
});
