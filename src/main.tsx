import "@fontsource-variable/bricolage-grotesque";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Home } from "./Home";
import { Room } from "./Room";
import "./style.css";

// Two pages, so no router: "/" and "/r/<room id>".
const room = location.pathname.match(/^\/r\/([^/]*)/)?.[1];

createRoot(document.getElementById("root")!).render(
  <StrictMode>{room === undefined ? <Home /> : <Room id={room} />}</StrictMode>,
);
