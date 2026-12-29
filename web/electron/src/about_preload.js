// Modified for Triune.
// Narrow bridge for the bundled About window.

"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld(
  "triuneAbout",
  Object.freeze({
    getInfo: () => ipcRenderer.invoke("triune:about-get-info"),
    getDesktopUpdateStatus: () => ipcRenderer.invoke("triune:about-get-desktop-update-status"),
    checkDesktopUpdates: () => ipcRenderer.invoke("triune:about-check-desktop"),
    downloadDesktopUpdate: () => ipcRenderer.invoke("triune:about-download-desktop-update"),
    installDesktopUpdate: () => ipcRenderer.invoke("triune:about-install-desktop-update"),
    onDesktopUpdateStatus: (callback) => {
      const listener = (_event, status) => callback(status);
      ipcRenderer.on("triune:update-status", listener);
      return () => ipcRenderer.removeListener("triune:update-status", listener);
    },
    close: () => ipcRenderer.send("triune:about-close"),
  }),
);
