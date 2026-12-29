// Modified for Triune.
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("triuneBrowserPermission", {
  getInfo: () => ipcRenderer.invoke("triune:browser-permission-info"),
  choose: (choice) => ipcRenderer.invoke("triune:browser-permission-choose", choice),
});
