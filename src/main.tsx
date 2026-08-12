import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { platform } from "./electron-api";
import "./styles.css";

// Tag the document so CSS can reserve space for the native macOS traffic
// lights (top-left). Mirrors SiYuan's own `body.platform-darwin` convention.
if (platform === "darwin") {
  document.body.classList.add("platform-darwin");
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
