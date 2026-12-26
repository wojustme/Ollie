import React from "react";
import ReactDOM from "react-dom/client";
import "./styles.css";
import { App } from "./App";
import { ComputerHudWindow } from "./components/ComputerHudWindow";

const isComputerHud =
  new URLSearchParams(window.location.search).get("hud") === "computer";

const rootEl = document.getElementById("root");
if (rootEl) {
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      {isComputerHud ? <ComputerHudWindow /> : <App />}
    </React.StrictMode>
  );
}

if (!isComputerHud && import.meta.env.VITE_OLLIE_BENCH === "1") {
  void import("./bench");
}
