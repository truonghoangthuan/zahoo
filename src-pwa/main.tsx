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
document.documentElement.dataset.pwa = "true";
document.documentElement.classList.toggle("dark", loadThemePreference(prefersDark));
document.documentElement.style.fontSize = `${loadAppZoomPreference()}%`;
applyAccentColor(loadAccentColorPreference());

if ("serviceWorker" in navigator) {
  let reloadingForSwUpdate = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (reloadingForSwUpdate) return;
    reloadingForSwUpdate = true;
    window.location.reload();
  });

  window.addEventListener("load", () => {
    void navigator.serviceWorker
      .register("/sw.js")
      .then((registration) => {
        const announceWaiting = (worker: ServiceWorker | null) => {
          if (!worker) return;
          window.dispatchEvent(
            new CustomEvent("zahoo:sw-update-available", {
              detail: {
                applyUpdate: () => {
                  worker.postMessage({ type: "SKIP_WAITING" });
                },
              },
            })
          );
        };

        if (registration.waiting) {
          announceWaiting(registration.waiting);
        }

        registration.addEventListener("updatefound", () => {
          const installing = registration.installing;
          if (!installing) return;
          installing.addEventListener("statechange", () => {
            if (installing.state === "installed" && navigator.serviceWorker.controller) {
              announceWaiting(installing);
            }
          });
        });
      })
      .catch(() => {});
  });
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
