// 本项目部分代码由 AI 参与制作（AI 辅助编写与修订）；全部内容经维护者审核、修改与整合，由维护者对其准确性与合规性负责。详见 README.md / UPSTREAM.md 的「AI 参与声明」。
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App";
import { installUiScale } from "./uiScale";

installUiScale();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
