import "@fontsource-variable/jetbrains-mono";
import "@noah/ui/ui.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { language } from "./i18n";
import { applyTheme, getState, init } from "./state/store";
import "./styles/base.css";
import "./styles/project.css";
import "./styles/pages.css";

document.documentElement.lang = language();
applyTheme(getState().theme);
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
void init();
