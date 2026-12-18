import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import {
  applyAccentColor,
  capturePriorInstallState,
  loadAccentColorPreference,
  loadAppZoomPreference,
  loadThemePreference,
  markInitialInstallSeenIfFresh,
} from "./lib/preferences";
import "./styles/globals.css";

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

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
