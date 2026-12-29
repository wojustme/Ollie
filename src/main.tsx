import React from "react";
import ReactDOM from "react-dom/client";

const hudMode = new URLSearchParams(window.location.search).get("hud");
const isComputerHud = hudMode === "computer";
const isClickRippleHud = hudMode === "click-ripple";

if (isComputerHud) {
  document.documentElement.dataset.hud = "computer";
} else if (isClickRippleHud) {
  document.documentElement.dataset.hud = "click-ripple";
}

const rootEl = document.getElementById("root");
if (rootEl) {
  const root = ReactDOM.createRoot(rootEl);
  if (isComputerHud) {
    void Promise.all([
      import("./components/computer-hud.css"),
      import("./components/ComputerHudWindow"),
    ]).then(([, { ComputerHudWindow }]) => {
      root.render(
        <React.StrictMode>
          <ComputerHudWindow />
        </React.StrictMode>
      );
    });
  } else if (isClickRippleHud) {
    void Promise.all([
      import("./components/computer-ripple.css"),
      import("./components/ComputerRippleWindow"),
    ]).then(([, { ComputerRippleWindow }]) => {
      root.render(
        <React.StrictMode>
          <ComputerRippleWindow />
        </React.StrictMode>
      );
    });
  } else {
    void import("./DesktopApp").then(({ DesktopApp }) => {
      root.render(
        <React.StrictMode>
          <DesktopApp />
        </React.StrictMode>
      );
    });
  }
}

if (!isComputerHud && !isClickRippleHud && import.meta.env.VITE_OLLIE_BENCH === "1") {
  void import("./bench");
}
