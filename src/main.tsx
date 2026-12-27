import React from "react";
import ReactDOM from "react-dom/client";
import "./styles.css";
import { App } from "./App";
import { ComputerHudWindow } from "./components/ComputerHudWindow";
import { ComputerRippleWindow } from "./components/ComputerRippleWindow";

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
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      {isComputerHud ? (
        <ComputerHudWindow />
      ) : isClickRippleHud ? (
        <ComputerRippleWindow />
      ) : (
        <App />
      )}
    </React.StrictMode>
  );
}

if (!isComputerHud && !isClickRippleHud && import.meta.env.VITE_OLLIE_BENCH === "1") {
  void import("./bench");
}
