import "@fontsource-variable/bricolage-grotesque";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Home } from "./Home";
import { Room } from "./Room";
import { SideBySide } from "./SideBySide";
import "./style.css";

// Three pages, so no router: "/", "/r/<room id>" and "/two/<room id>".
const [, page, room = ""] = location.pathname.split("/");

createRoot(document.getElementById("root")!).render(
  <StrictMode>{page === "r" ? <Room id={room} /> : page === "two" ? <SideBySide id={room} /> : <Home />}</StrictMode>,
);
