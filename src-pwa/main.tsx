import React from "react";
import ReactDOM from "react-dom/client";
import App from "../src/App";
import {
  applyAccentColor,
  capturePriorInstallState,
  loadAccentColorPreference,
  loadAppZoomPreference,
  loadThemePreference,
  markInitialInstallSeenIfFresh,
} from "../src/lib/preferences";
import "../src/styles/globals.css";

capturePriorInstallState();
if (typeof __APP_VERSION__ !== "undefined") {
  markInitialInstallSeenIfFresh(__APP_VERSION__);
}

const prefersDark =
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-color-scheme: dark)").matches;
document.documentElement.classList.toggle("dark", loadThemePreference(prefersDark));
document.documentElement.style.fontSize = `${loadAppZoomPreference()}%`;
applyAccentColor(loadAccentColorPreference());

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
