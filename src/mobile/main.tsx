import React from "react";
import ReactDOM from "react-dom/client";
import "../styles.css";
import "./mobile.css";
import { MobileApp } from "./MobileApp.tsx";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <MobileApp />
  </React.StrictMode>
);
