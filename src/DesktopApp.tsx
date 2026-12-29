import React from "react";
import "./styles.css";
import { App } from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";

export const DesktopApp: React.FC = () => (
  <ErrorBoundary scope="root" allowReload>
    <App />
  </ErrorBoundary>
);
