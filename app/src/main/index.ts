import { app, BrowserWindow, shell } from "electron";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";

import { registerIpcHandlers, cancelBackgroundWork } from "./ipc/handlers";
import { terminateEmbeddingWorker } from "./agent/embeddings";
import { terminateRerankerWorker } from "./agent/reranker";
import { flushLangfuse } from "./agent/langfuse-telemetry";
import { initTracing } from "./tracing";
import { installErrorSafetyNet } from "./net-errors";

void initTracing();   // dev-only OTLP/Langfuse tracing; nothing happens unless its env vars are set

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Resolve the icon path - works in both dev and production
const getIconPath = (): string => {
  // In production (built app), icon is in the app resources
  const productionIcon = path.join(__dirname, "../renderer/assets/icon.png");
  // In dev, use the src directory directly
  const devIcon = path.join(__dirname, "../../src/renderer/assets/icon.png");
  
  try {
    // Try production path first
    const fs = require("fs");
    if (fs.existsSync(productionIcon)) {
      return productionIcon;
    }
    return devIcon;
  } catch {
    return devIcon;
  }
};

let mainWindow: BrowserWindow | null = null;
installErrorSafetyNet(() => mainWindow);   // a dropped network shows in the banner, not as a crash dialog

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    title: "InboxPie",
    icon: getIconPath(),
    backgroundColor: "#0f1117",
    webPreferences: {
      preload: path.join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Only web and mail links leave the app — any other scheme (file:, smb:, a custom app's) would be
  // opened by macOS with no further check.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  // The window only ever shows the app's own page; a link must never replace it. (A reload of the same
  // page — the app's own "reset" does one — is the same URL and still goes through.)
  mainWindow.webContents.on("will-navigate", (event) => {
    if (event.url !== mainWindow?.webContents.getURL()) event.preventDefault();
  });

  // When the renderer reloads (Cmd+R / dev hot-reload), tear down background work so
  // orphaned scan subprocesses and index loops don't pile up across reloads.
  let hasLoadedOnce = false;
  mainWindow.webContents.on("did-start-loading", () => {
    if (hasLoadedOnce) cancelBackgroundWork();
    hasLoadedOnce = true;
  });
  // A crashed/killed renderer should also stop its background work.
  mainWindow.webContents.on("render-process-gone", () => cancelBackgroundWork());

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"));
  }

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  registerIpcHandlers(() => mainWindow);
  createWindow();

  // The vector index and its local models were removed: free the space they took on disk (≈ 440 MB).
  for (const dir of ["lancedb", "models"]) {
    fs.rm(path.join(os.homedir(), ".inboxpie", dir), { recursive: true, force: true }, () => {});
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  // Kill scan subprocesses and stop background work so nothing lingers after the app exits.
  cancelBackgroundWork();
  // The Deep search models run in worker threads — stop them too.
  terminateEmbeddingWorker();
  terminateRerankerWorker();
  // Best-effort: deliver any traces still sitting in the batch buffer. Not awaited —
  // Langfuse tracing is opt-in dev tooling, not worth delaying app shutdown for.
  flushLangfuse().catch(() => {});
});
